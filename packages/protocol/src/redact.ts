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

/** Match literal values left to right, longest first. Never compile secrets into a RegExp:
 * an engine size error can include the entire expression in a diagnostic. */
export function compileLiteralRedactor(values: Iterable<string>, marker: RegExp) {
  interface Branch { edge: string; value?: string; children?: Map<number, Branch> }
  // Keep each shared prefix as one edge. A large key with no siblings costs one node.
  function indexValues(fromIndex: number, limit: number, start: number): Map<number, Branch> {
    const index = new Map<number, Branch>()
    for (let i = fromIndex; i < limit;) {
      const first = sorted[i]!
      const code = first.charCodeAt(start)
      let end = i + 1
      while (end < limit && sorted[end]!.charCodeAt(start) === code) end++
      const last = sorted[end - 1]!
      let split = start + 1
      while (split < first.length && first[split] === last[split]) split++
      const branch: Branch = { edge: first.slice(start, split) }
      if (first.length === split) branch.value = first
      const from = branch.value ? i + 1 : i
      if (from < end) branch.children = indexValues(from, end, split)
      index.set(code, branch)
      i = end
    }
    return index
  }
  const sorted = Array.from(new Set(values)).sort()
  if (sorted[0] === '') throw new Error('A redaction value must be non-empty')
  const root = indexValues(0, sorted.length, 0)
  // Only the initial code units are used to skip irrelevant text. The expression is bounded by the alphabet.
  const starts = [...root.keys()].map(code => `\\u${code.toString(16).padStart(4, '0')}`).join('')
  const pattern = `(${marker.source})|[${starts}]`
  function* matches(text: string) {
    const candidates = new RegExp(pattern, 'g')
    for (let match = candidates.exec(text); match; match = candidates.exec(text)) {
      const index = match.index
      if (!match[0]) throw new Error('Redaction markers must not match empty text')
      if (match[1]) {
        yield { index, value: match[1], reserved: true }
        continue
      }
      let pos = index
      let value: string | undefined
      let node = root.get(text.charCodeAt(pos))
      while (node && text.startsWith(node.edge, pos)) {
        pos += node.edge.length
        if (node.value) value = node.value
        node = node.children?.get(text.charCodeAt(pos))
      }
      if (!value) continue
      candidates.lastIndex = index + value.length
      yield { index, value, reserved: false }
    }
  }
  function replace(text: string, substitute: (value: string) => string): string {
    let result = '', offset = 0
    for (const match of matches(text)) {
      if (match.reserved) continue
      result += text.slice(offset, match.index) + substitute(match.value)
      offset = match.index + match.value.length
    }
    return offset ? result + text.slice(offset) : text
  }
  return { matches, replace }
}
