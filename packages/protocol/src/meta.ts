/** Generic namespaced meta extension (JSON-safe boundary contract, browser-safe). */
import { HelmxError } from './error.js'
import {
  assertNoForbiddenJsonKeys,
  definePlainJsonProperty,
  readOwnEnumerableDataProperty,
  readPlainArrayElements,
  type PlainJsonGuardOptions,
} from './json-safe.js'
import { isPlainObject } from './utils.js'

export type JsonSafeValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonSafeValue[]
  | { readonly [key: string]: JsonSafeValue | undefined }

export type JsonSafeObject = { readonly [key: string]: JsonSafeValue | undefined }

/** Metadata envelope written by the host for a registered Composer intent. */
export const COMPOSER_INTENT_META_KEY = 'helmx.composer.intent' as const
export type AgentNamespacedMeta = Readonly<Record<string, JsonSafeObject>>

const MAX_META_DEPTH = 8
const MAX_META_KEYS_PER_LEVEL = 64
const MAX_META_ARRAY_LENGTH = 1024
const MAX_META_STRING_LENGTH = 65_536
const MAX_META_TOTAL_NODES = 4096

const metaError = (agentId: string, field: string, reason: string) =>
  new HelmxError('meta_invalid', `${field} from agent '${agentId}' is invalid: ${reason}`, 400, { agentId, field, reason })

function sanitizeJsonSafeValue(
  value: unknown,
  path: string,
  budget: { remaining: number },
  depth: number,
  agentId: string,
  field: string,
): JsonSafeValue {
  if (budget.remaining <= 0) throw metaError(agentId, field, `${path} exceeds the total meta node limit of ${MAX_META_TOTAL_NODES}`)
  budget.remaining -= 1
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'string') {
    if (value.length > MAX_META_STRING_LENGTH) throw metaError(agentId, field, `${path} string length exceeds ${MAX_META_STRING_LENGTH}`)
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw metaError(agentId, field, `${path} numeric value must be finite (NaN/Infinity rejected)`)
    return value
  }
  if (typeof value === 'object') {
    if (depth > MAX_META_DEPTH) throw metaError(agentId, field, `${path} nesting depth exceeds ${MAX_META_DEPTH}`)
    const guardOpts: PlainJsonGuardOptions = {
      makeError: (reason) => metaError(agentId, field, reason),
      sparseHoleReason: 'array element must not be undefined (sparse holes rejected)',
    }
    if (Array.isArray(value)) {
      if (value.length > MAX_META_ARRAY_LENGTH) throw metaError(agentId, field, `${path} array length exceeds ${MAX_META_ARRAY_LENGTH}`)
      return readPlainArrayElements(value, path, guardOpts).map((item, i) => {
        if (item === undefined) throw metaError(agentId, field, `${path}[${i}] array element must not be undefined (sparse holes rejected)`)
        return sanitizeJsonSafeValue(item, `${path}[${i}]`, budget, depth + 1, agentId, field)
      })
    }
    if (!isPlainObject(value)) {
      throw metaError(agentId, field, `${path} must be a plain object (class instances/Date/Map and other structured values rejected)`)
    }
    assertNoForbiddenJsonKeys(value, path, guardOpts)
    const ownKeys = Reflect.ownKeys(value)
    if (ownKeys.length > MAX_META_KEYS_PER_LEVEL) throw metaError(agentId, field, `${path} object key count exceeds ${MAX_META_KEYS_PER_LEVEL}`)
    const out: Record<string, JsonSafeValue> = {}
    for (const rawOwnKey of ownKeys) {
      const { rawKey: key, value: propValue } = readOwnEnumerableDataProperty(value, rawOwnKey, path, guardOpts)
      if (key.length > MAX_META_STRING_LENGTH) throw metaError(agentId, field, `${path} key name too long`)
      if (propValue === undefined) continue
      definePlainJsonProperty(out, key, sanitizeJsonSafeValue(propValue, `${path}.${key}`, budget, depth + 1, agentId, field))
    }
    return out
  }
  throw metaError(agentId, field, `${path} contains a non-JSON-safe value (${typeof value}; functions/Symbols/undefined rejected)`)
}

/** Validate and deep-clone namespaced meta envelope (`namespace -> plain JSON-safe object`). */
export function sanitizeAgentNamespacedMeta(value: unknown, context: { agentId: string; field: string }): AgentNamespacedMeta {
  if (value === undefined) return {}
  if (!isPlainObject(value)) throw metaError(context.agentId, context.field, 'must be a map from namespaces to plain objects')
  const guardOpts: PlainJsonGuardOptions = { makeError: (reason) => metaError(context.agentId, context.field, reason) }
  assertNoForbiddenJsonKeys(value, 'meta', guardOpts)
  const ownKeys = Reflect.ownKeys(value)
  if (ownKeys.length > MAX_META_KEYS_PER_LEVEL) {
    throw metaError(context.agentId, context.field, `meta namespace count exceeds ${MAX_META_KEYS_PER_LEVEL}`)
  }
  const budget = { remaining: MAX_META_TOTAL_NODES }
  const out: Record<string, JsonSafeObject> = {}
  for (const rawOwnKey of ownKeys) {
    const { rawKey: namespace, value: slot } = readOwnEnumerableDataProperty(value, rawOwnKey, 'meta', guardOpts)
    if (namespace.trim() === '') throw metaError(context.agentId, context.field, 'namespace keys must be non-empty, non-whitespace-only strings')
    if (namespace.length > MAX_META_STRING_LENGTH) throw metaError(context.agentId, context.field, 'meta namespace key name too long')
    if (!isPlainObject(slot)) {
      throw metaError(context.agentId, context.field, `the value of namespace '${namespace}' must be a plain object (business fields are validated by the namespace-owner plugin)`)
    }
    definePlainJsonProperty(out, namespace, sanitizeJsonSafeValue(slot, `meta.${namespace}`, budget, 0, context.agentId, context.field) as JsonSafeObject)
  }
  return out
}
