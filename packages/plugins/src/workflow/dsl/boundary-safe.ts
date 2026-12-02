/**
 * dsl/boundary-safe.ts — Leaf boundary-safety primitives and JSON Schema compilers
 * shared by `meta.ts` and `boundary.ts` (breaks the `meta.ts <-> boundary.ts` ESM cycle).
 */
import { assertSchemaCompilable, validateOrThrow, type JsonSchema } from '@helmx/protocol'
import type { CompiledSchema } from './types.js'

export const MAX_SCHEMA_BYTES = 64 * 1024

export class WorkflowRuntimeError extends Error {}

export type SchemaCompilation =
  | { ok: true; compiled: CompiledSchema }
  | { ok: false; message: string }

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
): { ok: true; args: unknown } | { ok: false; message: string } {
  const compiled = compileWorkflowObjectSchema(schema, 'meta.inputSchema')
  if (!compiled.ok) return compiled
  const candidate = args === undefined ? {} : args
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
