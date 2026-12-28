import { describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { compileLiteralRedactor, redactJsonValue, safeResultText } from '../src/index.js'

describe('safeResultText & redactJsonValue', () => {
  it('serializes strings/objects with redaction and rejects unserializable values', () => {
    const redact = (t: string): string => t.replaceAll('sk-123', '[REDACTED]')
    assert.equal(safeResultText('hello'), 'hello')
    assert.equal(safeResultText('secret-token', (t) => t.replaceAll('secret', '***')), '***-token')
    assert.equal(safeResultText(undefined), '')
    assert.equal(safeResultText({ token: 'sk-123', nested: { list: ['ok', 'sk-123'] } }, redact), '{"token":"[REDACTED]","nested":{"list":["ok","[REDACTED]"]}}')
    assert.equal(safeResultText({ a: 1, b: null, c: true }), '{"a":1,"b":null,"c":true}')

    const cyclic: Record<string, unknown> = {}
    cyclic['self'] = cyclic
    assert.throws(() => safeResultText(cyclic), /invalid_json_value|Output must/)
    assert.throws(() => safeResultText({ fn: () => {} }), /invalid_json_value|Output must/)
  })

  it('supports stripUndefined modes while rejecting sparse arrays, array undefined, key conflicts, and preserving __proto__ safely', () => {
    const redact = (t: string): string => t.replaceAll('sec-1', '[REDACTED]').replaceAll('sec-2', '[REDACTED]')
    assert.throws(() => redactJsonValue({ a: 1, b: undefined }, redact), /Output must be JSON data/)
    assert.deepEqual(
      redactJsonValue({ a: 'sec-1', b: undefined, nested: { ok: true, drop: undefined } }, redact, { stripUndefined: 'object-proto-only' }),
      { a: '[REDACTED]', nested: { ok: true } },
    )
    assert.throws(() => redactJsonValue([1, undefined, 2], redact, { stripUndefined: 'object-proto-only' }), /Output must be JSON data/)

    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1, b: undefined })
    assert.throws(() => redactJsonValue(nullProto, redact, { stripUndefined: 'object-proto-only' }), /Output must be JSON data/)
    assert.deepEqual(redactJsonValue(nullProto, redact, { stripUndefined: 'plain' }), { a: 1 })
    assert.throws(() => redactJsonValue({ 'sec-1': 'a', 'sec-2': 'b' }, redact), /Redacted output fields collide/)

    const sparse = new Array<number>(2)
    sparse[1] = 42
    assert.throws(() => redactJsonValue(sparse, redact), /sparse arrays/)

    const redactedProto = redactJsonValue(JSON.parse('{"__proto__":"sec-1","ok":true}'), redact) as Record<string, unknown>
    assert.deepEqual([Object.hasOwn(redactedProto, '__proto__'), redactedProto['__proto__'], Object.getPrototypeOf(redactedProto)], [true, '[REDACTED]', Object.prototype])
  })
})

it('matches shared prefixes, Unicode and punctuation literally without rewriting markers or inserted values', () => {
  const matcher = compileLiteralRedactor(['map', 'maple', 'maple-leaf', 'maple-tree', '.+', '松', '[', '新词'], /\[safe\]/)
  const text = 'maples maple-tree maple-leaf maps [safe] .+ 雪松'
  const matches = matcher.matches(text)
  assert.equal(matches.next().value?.value, 'maple')
  assert.equal(matcher.replace(text, () => '新词'), '新词s 新词 新词 新词s [safe] 新词 雪新词')
  assert.deepEqual(Array.from(matches, m => m.value), ['maple-tree', 'maple-leaf', 'map', '[safe]', '.+', '松'])
})
