/**
 * safeResultText: the serialization contract from arbitrary values to
 * model-visible text (strings pass through redaction as-is; objects are
 * JSON-serialized with per-value redaction; undefined becomes the empty string;
 * unserializable values throw explicitly).
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { redactJsonValue, safeResultText } from '@helmx/protocol'

describe('safeResultText', () => {
  it('strings pass through redaction as-is; undefined becomes the empty string', { timeout: 60_000 }, () => {
    assert.equal(safeResultText('hello'), 'hello')
    assert.equal(safeResultText('secret-token', (t) => t.replaceAll('secret', '***')), '***-token')
    assert.equal(safeResultText(undefined), '')
  })

  it('objects are JSON-serialized with per-value (including key) redaction', { timeout: 60_000 }, () => {
    const redact = (t: string): string => t.replaceAll('sk-123', '[REDACTED]')
    assert.equal(
      safeResultText({ token: 'sk-123', nested: { list: ['ok', 'sk-123'] } }, redact),
      '{"token":"[REDACTED]","nested":{"list":["ok","[REDACTED]"]}}',
    )
    assert.equal(safeResultText({ a: 1, b: null, c: true }), '{"a":1,"b":null,"c":true}')
  })

  it('unserializable values (circular references / non-plain objects) throw explicitly, never silently degrade', { timeout: 60_000 }, () => {
    const cyclic: Record<string, unknown> = {}
    cyclic['self'] = cyclic
    assert.throws(() => safeResultText(cyclic), /invalid_json_value|Output must/)
    assert.throws(() => safeResultText({ fn: () => {} }), /invalid_json_value|Output must/)
  })
})

describe('redactJsonValue', () => {
  it('supports single-pass stripUndefined modes while rejecting sparse arrays, array undefined, and key conflicts', { timeout: 60_000 }, () => {
    const redact = (t: string): string => t.replaceAll('sec-1', '[REDACTED]').replaceAll('sec-2', '[REDACTED]')

    // Default strict mode rejects undefined properties
    assert.throws(() => redactJsonValue({ a: 1, b: undefined }, redact), /Output must be JSON data/)

    // object-proto-only strips undefined on Object.prototype objects, but still rejects array undefined and null-proto undefined
    assert.deepEqual(
      redactJsonValue({ a: 'sec-1', b: undefined, nested: { ok: true, drop: undefined } }, redact, {
        stripUndefined: 'object-proto-only',
      }),
      { a: '[REDACTED]', nested: { ok: true } },
    )
    assert.throws(
      () => redactJsonValue([1, undefined, 2], redact, { stripUndefined: 'object-proto-only' }),
      /Output must be JSON data/,
    )
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1, b: undefined })
    assert.throws(
      () => redactJsonValue(nullProto, redact, { stripUndefined: 'object-proto-only' }),
      /Output must be JSON data/,
    )
    assert.deepEqual(
      redactJsonValue(nullProto, redact, { stripUndefined: 'plain' }),
      { a: 1 },
    )

    // Key collision after redaction throws redacted_key_conflict
    assert.throws(
      () => redactJsonValue({ 'sec-1': 'a', 'sec-2': 'b' }, redact),
      /Redacted output fields collide/,
    )

    // Sparse arrays throw explicitly
    const sparse = new Array<number>(2)
    sparse[1] = 42
    assert.throws(() => redactJsonValue(sparse, redact), /sparse arrays/)

    // Own __proto__ key is preserved as a normal own property without mutating prototype
    const withProto = JSON.parse('{"__proto__":"sec-1","ok":true}') as Record<string, unknown>
    const redactedProto = redactJsonValue(withProto, redact) as Record<string, unknown>
    assert.equal(Object.hasOwn(redactedProto, '__proto__'), true)
    assert.equal(redactedProto['__proto__'], '[REDACTED]')
    assert.equal(Object.getPrototypeOf(redactedProto), Object.prototype)
  })
})
