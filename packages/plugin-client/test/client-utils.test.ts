import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as SDK from '../src/index.js'
import * as PureSDK from '../src/pure.js'

test('client-utils exports match across main and pure entries', () => {
  const names = [
    'isRecord', 'asRecord', 'parseStrictArray', 'isPosInt', 'isNonNegInt',
    'readString', 'readNonEmptyString', 'readTrimmedString', 'readTrimmedStrings',
    'readEnumValue', 'formatErrorMessage', 'utf8ByteLength', 'truncateText',
    'pad2', 'getBoundedCacheEntry', 'putBoundedCacheEntry',
  ] as const
  for (const name of names) {
    assert.ok(typeof SDK[name] === 'function', `SDK.${name} must be a function`)
    assert.equal(SDK[name], PureSDK[name], `${name} must be shared between index and pure`)
  }
})

test('strict array decoding preserves order and rejects partial results', () => {
  const decode = (item: unknown) => SDK.isNonNegInt(item) ? item : undefined
  assert.deepEqual(SDK.parseStrictArray([], decode), [])
  assert.deepEqual(SDK.parseStrictArray([2, 0, 1], decode), [2, 0, 1])
  assert.equal(SDK.parseStrictArray([1, '2', 3], decode), undefined)
  assert.equal(SDK.parseStrictArray({ 0: 1 }, decode), undefined)
})

test('record, integer, string, and enum decoders enforce exact boundaries', () => {
  const plain = { a: 1 }
  assert.equal(SDK.isRecord(plain), true)
  assert.equal(SDK.asRecord(plain), plain)
  for (const bad of [null, undefined, [], 'x', 0, true]) {
    assert.equal(SDK.isRecord(bad), false)
    assert.equal(SDK.asRecord(bad), undefined)
  }

  assert.equal(SDK.isPosInt(1), true)
  assert.equal(SDK.isPosInt(Number.MAX_SAFE_INTEGER), true)
  for (const bad of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1']) {
    assert.equal(SDK.isPosInt(bad), false)
  }

  assert.equal(SDK.isNonNegInt(0), true)
  assert.equal(SDK.isNonNegInt(42), true)
  for (const bad of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '0']) {
    assert.equal(SDK.isNonNegInt(bad), false)
  }

  const rec = { empty: '', spaces: '   ', padded: ' hi ', raw: ' a ', num: 3 }
  assert.equal(SDK.readString(rec, 'empty'), '')
  assert.equal(SDK.readString(rec, 'padded'), ' hi ')
  assert.equal(SDK.readString(rec, 'num'), undefined)
  assert.equal(SDK.readNonEmptyString(rec, 'empty'), undefined)
  assert.equal(SDK.readNonEmptyString(rec, 'spaces'), '   ')
  assert.equal(SDK.readTrimmedString(rec, 'spaces'), undefined)
  assert.equal(SDK.readTrimmedString(rec, 'padded'), 'hi')
  assert.deepEqual(SDK.readTrimmedStrings(rec, ['empty', 'spaces', 'padded', 'raw', 'num']), { padded: 'hi', raw: 'a' })

  const allowed = new Set(['a', 'b'] as const)
  assert.equal(SDK.readEnumValue('a', allowed), 'a')
  assert.equal(SDK.readEnumValue('c', allowed), undefined)
  assert.equal(SDK.readEnumValue(1, allowed), undefined)

  assert.equal(SDK.formatErrorMessage(new Error('boom')), 'boom')
  assert.equal(SDK.formatErrorMessage('plain'), 'plain')
  assert.equal(SDK.formatErrorMessage('plain', 'fallback'), 'fallback')
})

test('utf8ByteLength matches TextEncoder including astral and lone surrogate code units', () => {
  const encoder = new TextEncoder()
  const samples = ['', 'ascii', 'café', '你好世界', '🚀🎉', 'a\uD800b', '\uDC00', '\uD83D\uDE00\uD83D']
  for (const sample of samples) {
    assert.equal(SDK.utf8ByteLength(sample), encoder.encode(sample).length, JSON.stringify(sample))
  }
})

test('truncateText, pad2, and bounded LRU cache helpers behave cleanly', () => {
  assert.equal(SDK.truncateText('hello', 5), 'hello')
  assert.equal(SDK.truncateText('hello world', 6), 'hello…')
  assert.equal(SDK.truncateText('hello world', 7, { trimEnd: true }), 'hello…')
  assert.equal(SDK.truncateText('abcdef', 1), 'a…')

  assert.equal(SDK.pad2(0), '00')
  assert.equal(SDK.pad2(7), '07')
  assert.equal(SDK.pad2(12), '12')

  const cache = new Map<string, number>()
  SDK.putBoundedCacheEntry(cache, 'a', 1, 0)
  assert.equal(cache.size, 0)

  SDK.putBoundedCacheEntry(cache, 'a', 1, 2)
  SDK.putBoundedCacheEntry(cache, 'b', 2, 2)
  assert.equal(SDK.getBoundedCacheEntry(cache, 'missing'), undefined)
  assert.equal(SDK.getBoundedCacheEntry(cache, 'a'), 1)
  SDK.putBoundedCacheEntry(cache, 'c', 3, 2)
  assert.deepEqual([...cache.entries()], [['a', 1], ['c', 3]])

  // Updating an existing key refreshes recency without evicting another entry.
  SDK.putBoundedCacheEntry(cache, 'a', 10, 2)
  SDK.putBoundedCacheEntry(cache, 'd', 4, 2)
  assert.deepEqual([...cache.entries()], [['a', 10], ['d', 4]])
})
