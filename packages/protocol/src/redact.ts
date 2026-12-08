/**
 * JSON value redaction traversal (the single implementation shared by kernel and plugins).
 *
 * JSON string values are processed before serialization, avoiding misses caused by quote and
 * newline escaping. Strict mode: rejects circular references, sparse arrays, non-plain objects
 * and undefined values — any input that cannot be redacted faithfully throws explicitly,
 * never silently passing through (honesty discipline).
 */
import { HelmxError } from './error.js'

/** Any value -> model-visible text (strings pass through redaction as-is; objects are JSON-serialized with per-value redaction; undefined becomes empty string). */
export function safeResultText(value: unknown, redact: (text: string) => string = (text) => text): string {
  if (typeof value === 'string') return redact(value)
  if (value === undefined) return ''
  return JSON.stringify(redactJsonValue(value, redact))
}

export interface RedactJsonOptions {
  /**
   * Optional mode for omitting own object properties whose value is `undefined` during the same
   * traversal (avoiding a separate pre-pass deep clone):
   * - `'object-proto-only'`: omit `undefined` properties on `Object.prototype` objects only (matching
   *   `pruneUndefined` semantics so `null`-prototype objects with `undefined` still fail explicitly);
   * - `'plain'`: omit `undefined` properties on both `Object.prototype` and `null`-prototype objects.
   * Arrays never strip `undefined` elements (they continue to reject with `invalid_json_value`).
   */
  readonly stripUndefined?: 'object-proto-only' | 'plain'
}

export function redactJsonValue(
  value: unknown,
  redact: (text: string) => string,
  options?: RedactJsonOptions,
): unknown {
  const stripMode = options?.stripUndefined
  const visiting = new WeakSet<object>()
  function visit(current: unknown): unknown {
    if (current === null || typeof current === 'boolean') return current
    if (typeof current === 'string') return redact(current)
    if (typeof current === 'number' && Number.isFinite(current)) return current
    if (typeof current !== 'object' || visiting.has(current)) {
      throw new HelmxError('invalid_json_value', 'Output must be JSON data free of cycles and undefined values', 500)
    }
    visiting.add(current)
    try {
      if (Array.isArray(current)) {
        const len = current.length
        const result = new Array<unknown>(len)
        for (let i = 0; i < len; i++) {
          if (!Object.hasOwn(current, i)) throw new HelmxError('invalid_json_value', 'Output must not contain sparse arrays', 500)
          result[i] = visit(current[i])
        }
        return result
      }
      const prototype = Object.getPrototypeOf(current)
      if (prototype !== Object.prototype && prototype !== null) {
        throw new HelmxError('invalid_json_value', 'Output must not contain non-JSON objects', 500)
      }
      const stripUndefinedHere =
        stripMode === 'plain' || (stripMode === 'object-proto-only' && prototype === Object.prototype)
      const record = current as Record<string, unknown>
      const out: Record<string, unknown> = {}
      for (const key in record) {
        if (!Object.hasOwn(record, key)) continue
        const item = record[key]
        if (stripUndefinedHere && item === undefined) continue
        const redactedKey = redact(key)
        if (Object.hasOwn(out, redactedKey)) {
          throw new HelmxError('redacted_key_conflict', 'Redacted output fields collide', 500)
        }
        const redactedItem = visit(item)
        if (redactedKey === '__proto__') {
          Object.defineProperty(out, '__proto__', {
            value: redactedItem,
            enumerable: true,
            writable: true,
            configurable: true,
          })
        } else {
          out[redactedKey] = redactedItem
        }
      }
      return out
    } finally {
      visiting.delete(current)
    }
  }
  return visit(value)
}
