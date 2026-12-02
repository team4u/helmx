/**
 * dsl/boundary-safe.ts — Leaf boundary-safety primitives and JSON Schema compilers
 * shared by `meta.ts` and `boundary.ts` (breaks the `meta.ts <-> boundary.ts` ESM cycle).
 */
import {
  assertJsonSafe,
  assertSchemaCompilable,
  definePlainJsonProperty,
  isPlainObject,
  validateOrThrow,
  type JsonSchema,
} from '@helmx/protocol'
import type { CompiledSchema } from './types.js'

export const MAX_SCHEMA_BYTES = 64 * 1024

export class WorkflowRuntimeError extends Error {}

export type SchemaCompilation =
  | { ok: true; compiled: CompiledSchema }
  | { ok: false; message: string }

export interface ValidateWorkflowInputArgsOptions {
  /** Whether to fill missing properties from schema `default` declarations (default: true). */
  applyDefaults?: boolean
}

function cloneJsonValue<T>(value: T): T {
  return assertJsonSafe(value, { path: 'default' }) as T
}

function applyObjectSchemaDefaults(
  schemaNode: Record<string, unknown>,
  value: Record<string, unknown>,
  visited = new Set<object>(),
): Record<string, unknown> {
  const properties = schemaNode['properties']
  if (!isPlainObject(properties) || visited.has(schemaNode)) {
    return { ...value }
  }
  visited.add(schemaNode)
  try {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      definePlainJsonProperty(out, k, v)
    }
    for (const [key, rawProp] of Object.entries(properties)) {
      if (!isPlainObject(rawProp)) continue
      const hasProvided = Object.hasOwn(out, key) && out[key] !== undefined
      if (!hasProvided) {
        if (!Object.hasOwn(rawProp, 'default') || rawProp['default'] === undefined) {
          continue
        }
        const defaulted = cloneJsonValue(rawProp['default'])
        const resolved =
          isPlainObject(defaulted) && isPlainObject(rawProp['properties'])
            ? applyObjectSchemaDefaults(rawProp, defaulted, visited)
            : defaulted
        definePlainJsonProperty(out, key, resolved)
        continue
      }
      const existing = out[key]
      if (isPlainObject(existing) && isPlainObject(rawProp['properties'])) {
        definePlainJsonProperty(out, key, applyObjectSchemaDefaults(rawProp, existing, visited))
      }
    }
    return out
  } finally {
    visited.delete(schemaNode)
  }
}

function validateSchemaPropertyDefaults(
  root: Record<string, unknown>,
  schemaNode: Record<string, unknown>,
  path: string,
  visited = new Set<object>(),
): string | undefined {
  const properties = schemaNode['properties']
  if (!isPlainObject(properties) || visited.has(schemaNode)) {
    return undefined
  }
  visited.add(schemaNode)
  try {
    const rootDefs = isPlainObject(root['$defs']) ? root['$defs'] : undefined
    const rootDefinitions = isPlainObject(root['definitions']) ? root['definitions'] : undefined
    for (const [key, rawProp] of Object.entries(properties)) {
      if (!isPlainObject(rawProp)) continue
      const propPath = `${path}.properties.${key}`
      if (isPlainObject(rawProp['properties'])) {
        const nestedError = validateSchemaPropertyDefaults(root, rawProp, propPath, visited)
        if (nestedError !== undefined) return nestedError
      }
      if (Object.hasOwn(rawProp, 'default') && rawProp['default'] !== undefined) {
        let defaultCandidate: unknown
        try {
          defaultCandidate = assertJsonSafe(rawProp['default'], { path: `${propPath}.default` })
        } catch (error) {
          return `${propPath}.default is not JSON-safe: ${error instanceof Error ? error.message : String(error)}`
        }
        if (isPlainObject(defaultCandidate) && isPlainObject(rawProp['properties'])) {
          defaultCandidate = applyObjectSchemaDefaults(rawProp, defaultCandidate)
        }
        const subSchema: Record<string, unknown> = { ...rawProp }
        if (rootDefs !== undefined && !Object.hasOwn(subSchema, '$defs')) {
          subSchema['$defs'] = rootDefs
        }
        if (rootDefinitions !== undefined && !Object.hasOwn(subSchema, 'definitions')) {
          subSchema['definitions'] = rootDefinitions
        }
        try {
          validateOrThrow(subSchema as JsonSchema, defaultCandidate, 'invalid default')
        } catch (error) {
          const detail =
            error instanceof Error ? error.message.replace(/^invalid default:\s*/, '') : String(error)
          return `${propPath}.default is invalid: ${detail}`
        }
      }
    }
    return undefined
  } finally {
    visited.delete(schemaNode)
  }
}

export function compileWorkflowObjectSchema(schema: unknown, label = 'schema'): SchemaCompilation {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    return { ok: false, message: `${label} must be a JSON Schema object.` }
  }
  const root = schema as Record<string, unknown>
  if (root['type'] !== 'object') {
    return {
      ok: false,
      message:
        label === 'agent() opts.schema'
          ? 'agent() opts.schema must have `type: "object"` at its root — it becomes the structured-output contract, ' +
            'and a non-object root is not something a model can be asked to fill.'
          : `${label} must have \`type: "object"\` at its root.`,
    }
  }
  let serialized: string
  try {
    serialized = JSON.stringify(root)
  } catch {
    return { ok: false, message: `${label} must be JSON-serializable.` }
  }
  if (serialized.length > MAX_SCHEMA_BYTES) {
    return {
      ok: false,
      message: `${label} is too large (${serialized.length} bytes; the limit is ${MAX_SCHEMA_BYTES}).`,
    }
  }
  try {
    assertSchemaCompilable(root as JsonSchema)
  } catch (error) {
    return {
      ok: false,
      message: `${label} is not a schema this runtime can validate: ${
        error instanceof Error ? error.message : String(error)
      }`,
    }
  }
  const defaultError = validateSchemaPropertyDefaults(root, root, label)
  if (defaultError !== undefined) {
    return { ok: false, message: defaultError }
  }
  return {
    ok: true,
    compiled: {
      schema: root,
      check(value: unknown): true | string {
        try {
          validateOrThrow(root as JsonSchema, value, 'schema mismatch')
          return true
        } catch (error) {
          return error instanceof Error ? error.message.replace(/^schema mismatch:\s*/, '') : String(error)
        }
      },
    },
  }
}

export function validateWorkflowInputArgs(
  schema: Record<string, unknown>,
  args: unknown,
  options?: ValidateWorkflowInputArgsOptions,
): { ok: true; args: unknown } | { ok: false; message: string } {
  const compiled = compileWorkflowObjectSchema(schema, 'meta.inputSchema')
  if (!compiled.ok) return compiled
  const rawCandidate = args === undefined ? {} : args
  const candidate =
    options?.applyDefaults !== false && isPlainObject(rawCandidate)
      ? applyObjectSchemaDefaults(schema, rawCandidate)
      : rawCandidate
  const verdict = compiled.compiled.check(candidate)
  if (verdict !== true) {
    return { ok: false, message: `workflow args do not match meta.inputSchema: ${verdict}` }
  }
  return { ok: true, args: candidate }
}

function boundaryError(what: string, path: string): WorkflowRuntimeError {
  return new WorkflowRuntimeError(`Cannot pass ${what} across the workflow VM boundary (at ${path}).`)
}

function walkBoundary(
  value: unknown,
  path: string,
  seen: Set<object>,
  allowRootUndefined: boolean,
): void {
  if (value === null) return
  const kind = typeof value
  if (kind === 'string' || kind === 'boolean') return
  if (kind === 'number') {
    if (!Number.isFinite(value)) throw boundaryError('a non-finite number', path)
    return
  }
  if (kind === 'undefined') {
    if (allowRootUndefined) return
    throw boundaryError('undefined', path)
  }
  if (kind === 'bigint') throw boundaryError('a BigInt', path)
  if (kind === 'symbol') throw boundaryError('a symbol', path)
  if (kind === 'function') throw boundaryError('a function', path)
  if (kind !== 'object') throw boundaryError(`a ${kind}`, path)

  const object = value as object
  if (seen.has(object)) throw boundaryError('a circular structure', path)
  seen.add(object)

  if (Object.getOwnPropertySymbols(object).length > 0) {
    throw boundaryError('an object with symbol keys', path)
  }

  if (Array.isArray(object)) {
    for (let i = 0; i < object.length; i++) {
      if (!Object.hasOwn(object, i)) throw boundaryError('a sparse array', `${path}[${i}]`)
      walkBoundary(object[i], `${path}[${i}]`, seen, false)
    }
    seen.delete(object)
    return
  }

  const prototype = Object.getPrototypeOf(object)
  if (prototype !== null && prototype !== Object.prototype) {
    throw boundaryError('a non-plain object', path)
  }
  for (const [key, entry] of Object.entries(object)) {
    walkBoundary(entry, `${path}.${key}`, seen, false)
  }
  seen.delete(object)
}

export function assertBoundarySafe(
  value: unknown,
  path: string,
  allowRootUndefined = path === 'args',
): void {
  walkBoundary(value, path, new Set(), allowRootUndefined)
}
