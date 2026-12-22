/** JSON Schema boundary validator (TypeBox JIT `Compile` with pure-JS `Value.Check` fallback). */
import type { TSchema } from 'typebox'
import { Compile } from 'typebox/compile'
import { Check, Default, Errors } from 'typebox/value'
import { HelmxError } from './error.js'
import type { JsonSchema } from './plugin-dto.js'
import type { Schema } from './schema-builder.js'
import { activeSchemaFieldBranch, readSchemaFieldCondition } from './schema-form-contract.js'
import { isPlainObject } from './utils.js'

export interface ValidationIssue {
  instancePath?: string
  message?: string
  keyword?: string
  params?: Record<string, unknown>
}

export interface CompiledSchemaValidator<T = unknown> {
  check(value: unknown): value is T
  errors(value: unknown): ValidationIssue[]
  parse(value: unknown, message: string, code?: string, status?: number, extraDetails?: Record<string, unknown>): T
}

interface CompiledValidator {
  check(value: unknown): boolean
  errors(value: unknown): ValidationIssue[]
}

const JSON_SCHEMA_TYPES = new Set(['null', 'boolean', 'object', 'array', 'number', 'string', 'integer'])
const SCHEMA_MAP_KEYS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'] as const
const SUBSCHEMA_KEYS = [
  'additionalProperties', 'unevaluatedProperties', 'propertyNames',
  'not', 'if', 'then', 'else', 'contains', 'additionalItems', 'unevaluatedItems',
] as const
const SUBSCHEMA_ARRAY_KEYS = ['prefixItems', 'allOf', 'anyOf', 'oneOf'] as const
const NON_NEGATIVE_KEYS = [
  'minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties', 'minContains', 'maxContains',
] as const
const BOUND_KEYS = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'] as const

const compiledCache = new WeakMap<object, CompiledValidator>()
const validatedSchemas = new WeakSet<object>()
const publicValidatorCache = new WeakMap<CompiledValidator, CompiledSchemaValidator<unknown>>()
const MAX_STRUCTURAL_SCHEMA_CACHE = 512
const structuralCache = new Map<string, CompiledValidator>()

function canonicalSchemaKey(node: unknown, seen = new Set<object>()): string | undefined {
  if (node === null || typeof node === 'boolean' || typeof node === 'string') return JSON.stringify(node)
  if (typeof node === 'number') return Number.isFinite(node) ? String(node) : undefined
  if (typeof node !== 'object' || seen.has(node)) return undefined
  seen.add(node)
  try {
    if (Array.isArray(node)) {
      const items: string[] = []
      for (const item of node) {
        const k = canonicalSchemaKey(item, seen)
        if (k === undefined) return undefined
        items.push(k)
      }
      return `[${items.join(',')}]`
    }
    if (!isPlainObject(node)) return undefined
    const entries: string[] = []
    for (const prop of Object.keys(node)) {
      const k = canonicalSchemaKey(node[prop], seen)
      if (k === undefined) return undefined
      entries.push(`${JSON.stringify(prop)}:${k}`)
    }
    return `{${entries.join(',')}}`
  } finally {
    seen.delete(node)
  }
}

const invalidSchemaError = (schema: unknown, reason: string) =>
  new HelmxError('invalid_plugin_schema', `JSON Schema compilation failed: ${reason}`, 500, { schema })

function assertValidRegex(root: JsonSchema, pattern: unknown, label: string): void {
  if (typeof pattern !== 'string') throw invalidSchemaError(root, `${label} must be a string`)
  try {
    new RegExp(pattern)
  } catch (error) {
    throw invalidSchemaError(root, `${label} invalid regex: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function assertValidSubschema(
  root: JsonSchema,
  node: unknown,
  path: string,
  visited: Set<object>,
  allowBoolean: boolean,
  inspect?: (node: JsonSchema, path: string) => void,
): void {
  if (typeof node === 'boolean') {
    if (!allowBoolean) throw invalidSchemaError(root, `${path} must be a JSON Schema object`)
    return
  }
  if (!isPlainObject(node)) throw invalidSchemaError(root, `${path} must be a JSON Schema object`)
  if (visited.has(node)) return
  visited.add(node)
  inspect?.(node, path)

  if (node['$async'] !== undefined) {
    throw new HelmxError(
      'invalid_plugin_schema',
      'Declared JSON Schema contains $async: the core synchronous validation boundary does not support async schemas',
      500,
      { schema: root },
    )
  }

  const rawType = node['type']
  if (rawType !== undefined) {
    const okStr = typeof rawType === 'string' && JSON_SCHEMA_TYPES.has(rawType)
    const okArr =
      Array.isArray(rawType) &&
      rawType.length > 0 &&
      new Set(rawType).size === rawType.length &&
      rawType.every((item) => typeof item === 'string' && JSON_SCHEMA_TYPES.has(item))
    if (!okStr && !okArr) throw invalidSchemaError(root, `${path}.type "${String(rawType)}" is not a valid JSON Schema type`)
  }
  if (node['$ref'] !== undefined && (typeof node['$ref'] !== 'string' || node['$ref'].length === 0)) {
    throw invalidSchemaError(root, `${path}.$ref must be a non-empty string`)
  }
  if (node['required'] !== undefined && (!Array.isArray(node['required']) || !node['required'].every((k) => typeof k === 'string'))) {
    throw invalidSchemaError(root, `${path}.required must be an array of strings`)
  }
  if (node['enum'] !== undefined && (!Array.isArray(node['enum']) || node['enum'].length === 0)) {
    throw invalidSchemaError(root, `${path}.enum must be a non-empty array`)
  }
  if (node['pattern'] !== undefined) assertValidRegex(root, node['pattern'], `${path}.pattern`)
  if (node['uniqueItems'] !== undefined && typeof node['uniqueItems'] !== 'boolean') {
    throw invalidSchemaError(root, `${path}.uniqueItems must be a boolean`)
  }
  if (node['multipleOf'] !== undefined && (typeof node['multipleOf'] !== 'number' || !Number.isFinite(node['multipleOf']) || node['multipleOf'] <= 0)) {
    throw invalidSchemaError(root, `${path}.multipleOf must be a finite positive number`)
  }
  for (const key of BOUND_KEYS) {
    if (node[key] !== undefined && (typeof node[key] !== 'number' || !Number.isFinite(node[key]))) {
      throw invalidSchemaError(root, `${path}.${key} must be a finite number`)
    }
  }
  for (const key of NON_NEGATIVE_KEYS) {
    if (node[key] !== undefined && (typeof node[key] !== 'number' || !Number.isFinite(node[key]) || node[key] < 0)) {
      throw invalidSchemaError(root, `${path}.${key} must be a finite non-negative number`)
    }
  }
  for (const key of SCHEMA_MAP_KEYS) {
    const mapVal = node[key]
    if (mapVal === undefined) continue
    if (!isPlainObject(mapVal)) throw invalidSchemaError(root, `${path}.${key} must be an object`)
    for (const [propKey, propSchema] of Object.entries(mapVal)) {
      if (key === 'patternProperties') assertValidRegex(root, propKey, `${path}.patternProperties["${propKey}"]`)
      assertValidSubschema(root, propSchema, `${path}.${key}.${propKey}`, visited, true, inspect)
    }
  }
  for (const key of SUBSCHEMA_KEYS) {
    if (node[key] !== undefined) assertValidSubschema(root, node[key], `${path}.${key}`, visited, true, inspect)
  }
  if (node['items'] !== undefined) {
    const items = node['items']
    if (Array.isArray(items)) items.forEach((sub, i) => assertValidSubschema(root, sub, `${path}.items[${i}]`, visited, true, inspect))
    else assertValidSubschema(root, items, `${path}.items`, visited, true, inspect)
  }
  for (const key of SUBSCHEMA_ARRAY_KEYS) {
    const arr = node[key]
    if (arr === undefined) continue
    if (!Array.isArray(arr) || arr.length === 0) throw invalidSchemaError(root, `${path}.${key} must be a non-empty array`)
    arr.forEach((sub, i) => assertValidSubschema(root, sub, `${path}.${key}[${i}]`, visited, true, inspect))
  }
}

function compile(schema: JsonSchema | TSchema): CompiledValidator {
  if (!isPlainObject(schema)) throw invalidSchemaError(schema, 'root schema must be a plain object')
  const cached = compiledCache.get(schema)
  if (cached) return cached

  const structuralKey = canonicalSchemaKey(schema)
  if (structuralKey !== undefined) {
    const hit = structuralCache.get(structuralKey)
    if (hit) {
      structuralCache.delete(structuralKey)
      structuralCache.set(structuralKey, hit)
      compiledCache.set(schema, hit)
      return hit
    }
  }

  if (!validatedSchemas.has(schema)) {
    assertValidSubschema(schema as JsonSchema, schema, '#', new Set<object>(), false)
    validatedSchemas.add(schema)
  }
  let validator: CompiledValidator
  try {
    const compiled = Compile(schema as never)
    compiled.Check({})
    validator = {
      check: (value) => compiled.Check(value),
      errors: (value) => [...(compiled.Errors(value) as Iterable<ValidationIssue>)],
    }
  } catch {
    try {
      Check(schema as never, {})
    } catch (error) {
      throw invalidSchemaError(schema, error instanceof Error ? error.message : String(error))
    }
    validator = {
      check: (value) => Check(schema as never, value),
      errors: (value) => [...(Errors(schema as never, value) as Iterable<ValidationIssue>)],
    }
  }
  compiledCache.set(schema, validator)
  if (structuralKey !== undefined) {
    if (structuralCache.size >= MAX_STRUCTURAL_SCHEMA_CACHE) {
      const oldest = structuralCache.keys().next().value
      if (oldest !== undefined) structuralCache.delete(oldest)
    }
    structuralCache.set(structuralKey, validator)
  }
  return validator
}

/** Pre-validate at registration boundary so invalid or `$async` schemas fail eagerly without JIT codegen. */
export function assertSchemaCompilable(schema: JsonSchema | TSchema, inspect?: (node: JsonSchema, path: string) => void): void {
  if (!isPlainObject(schema)) throw invalidSchemaError(schema, 'root schema must be a plain object')
  if (!inspect && (compiledCache.has(schema) || validatedSchemas.has(schema))) return
  assertValidSubschema(schema as JsonSchema, schema, '#', new Set<object>(), false, inspect)
  validatedSchemas.add(schema)
}

export function formatValidationIssues(errors: readonly ValidationIssue[] | null | undefined, maxIssues = 5): string {
  if (!errors || errors.length === 0) return 'Unknown validation error'
  return errors.slice(0, maxIssues).map((e) => `${e.instancePath || '(root)'} ${e.message ?? ''}`.trim()).join('; ')
}

export function findIssueByPathPrefix(
  errors: readonly ValidationIssue[],
  prefixes: readonly string[],
): ValidationIssue | undefined {
  for (const prefix of prefixes) {
    const match = errors.find((e) => e.instancePath === prefix || (e.instancePath?.startsWith(`${prefix}/`) ?? false))
    if (match) return match
  }
  return errors[0]
}

export function compileValidator<T = unknown>(schema: Schema<T> | JsonSchema | TSchema): CompiledSchemaValidator<T> {
  const compiled = compile(schema as JsonSchema | TSchema)
  const cached = publicValidatorCache.get(compiled)
  if (cached) return cached as CompiledSchemaValidator<T>
  const wrapped: CompiledSchemaValidator<T> = {
    check: (value): value is T => compiled.check(value),
    errors: (value) => compiled.errors(value),
    parse(value, message, code = 'validation_error', status = 400, extraDetails) {
      let ok: boolean
      try {
        ok = compiled.check(value)
      } catch (error) {
        throw invalidSchemaError(schema, error instanceof Error ? error.message : String(error))
      }
      if (!ok) {
        const issues = compiled.errors(value)
        throw new HelmxError(code, `${message}: ${formatValidationIssues(issues)}`, status, {
          ...(extraDetails ?? {}),
          errors: issues,
        })
      }
      return value as T
    },
  }
  publicValidatorCache.set(compiled, wrapped)
  return wrapped
}

export const checkSchema = <T = unknown>(schema: Schema<T> | JsonSchema | TSchema, value: unknown): value is T =>
  compileValidator<T>(schema).check(value)

export const parseOrThrow = <T = unknown>(
  schema: Schema<T> | JsonSchema | TSchema,
  value: unknown,
  message: string,
  code = 'validation_error',
  status = 400,
  extraDetails?: Record<string, unknown>,
): T => compileValidator<T>(schema).parse(value, message, code, status, extraDetails)

export const validateOrThrow = (
  schema: JsonSchema | TSchema,
  value: unknown,
  message: string,
  code = 'validation_error',
  status = 400,
  extraDetails?: Record<string, unknown>,
): void => {
  compileValidator(schema).parse(value, message, code, status, extraDetails)
}

/** Resolve declared defaults into existing objects or array items, leaving absent containers absent. */
export function applySchemaDefaults(schema: JsonSchema, value: unknown, maxNodes = Infinity): unknown {
  let remaining = maxNodes
  function visit(node: JsonSchema, input: unknown): unknown {
    if (--remaining < 0) throw new HelmxError('validation_error', 'JSON Schema defaults exceed the size limit', 400)
    const resolved = input === undefined && Object.hasOwn(node, 'default') ? Default({ default: node['default'] }, input) : input
    const properties = node['properties']
    const items = node['items']
    if (Array.isArray(resolved) && isPlainObject(items)) return resolved.map((entry) => visit(items, entry))
    if (!isPlainObject(resolved) || !isPlainObject(properties)) return resolved
    const condition = readSchemaFieldCondition(node)
    const selector = condition ? properties[condition.field] : undefined
    const current = condition ? own(resolved, condition.field) : undefined
    const branch = condition ? activeSchemaFieldBranch(condition, current !== undefined ? current : (isPlainObject(selector) ? selector['default'] : undefined)) : undefined
    const result = { ...resolved }
    for (const [key, field] of Object.entries(properties)) {
      if (!isPlainObject(field) || (branch?.forbidden.has(key) && !Object.hasOwn(resolved, key))) continue
      const next = visit(field, own(resolved, key))
      if (next !== undefined) Object.defineProperty(result, key, { value: next, enumerable: true, configurable: true, writable: true })
    }
    return result
  }
  return visit(schema, value)
}

function own(value: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined
}
