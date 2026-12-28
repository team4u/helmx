import assert from 'node:assert/strict'
import { test } from 'vitest'
import { redactJsonValue } from '@helmx/protocol'
import { SecretStash } from '../src/services/secret-stash.js'

test('redactJsonValue handles keys/values/quotes/newlines and rejects cycles, non-JSON, and key collisions', () => {
  const stash = new SecretStash()
  const secret = 'example"value\nnext line'
  stash.addRedaction(secret)
  const result = redactJsonValue({ [secret]: { list: [secret, '[REDACTED]'] } }, (t) => stash.redact(t))
  assert.deepEqual(result, { '[REDACTED]': { list: ['[REDACTED]', '[REDACTED]'] } })
  assert.equal(JSON.stringify(result).includes('example'), false)

  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  for (const val of [cyclic, { value: undefined }, [NaN], new Map(), Array(1)]) {
    assert.throws(() => redactJsonValue(val, (t) => t))
  }
  assert.throws(() => redactJsonValue({ first: 1, second: 2 }, () => 'same'), /Redacted output fields collide/)
})

test('SecretStash streaming redaction (chunk boundaries, longest-match prefix, immediate flush) and matcher cache invalidation', () => {
  for (const secret of ['ababa', '{{SECRET_mvch3tgr}}', '😀private😀', 'A'.repeat(5_000) + 'Z']) {
    const stash = new SecretStash()
    stash.addRedaction(secret)
    const input = 'padding'.repeat(600) + secret + 'after'.repeat(900)
    for (const size of [1, 2, 13, 4_096]) {
      const stream = stash.createStreamingRedactor()
      let actual = ''
      for (let off = 0; off < input.length; off += size) actual += stream.push(input.slice(off, off + size))
      actual += stream.flush()
      assert.equal(actual, stash.redact(input))
      assert.equal(actual.includes(secret), false)
    }
  }

  // Longest-match prefix & immediate non-buffered flush
  const s1 = new SecretStash()
  s1.addRedaction('abc')
  s1.addRedaction('abcdef')
  const st1 = s1.createStreamingRedactor()
  assert.equal(st1.push('abc') + st1.push('def-more') + st1.flush(), s1.redact('abcdef-more'))

  const s2 = new SecretStash()
  s2.addRedaction('managed-credential')
  const st2 = s2.createStreamingRedactor()
  assert.equal(st2.push('progress\n'), 'progress\n')
  assert.equal(st2.push('managed-'), '')
  assert.equal(st2.push('credential'), '[REDACTED]')
  assert.equal(st2.flush(), '')

  // Ref-counted matcher cache invalidation
  const s3 = new SecretStash()
  assert.equal(s3.redact('hello world'), 'hello world')
  const d1 = s3.addRedaction('alpha-secret')
  const d1Dup = s3.addRedaction('alpha-secret')
  const d2 = s3.addRedaction('beta-secret')
  assert.equal(s3.redact('alpha-secret and beta-secret'), '[REDACTED] and [REDACTED]')
  d1()
  assert.equal(s3.redact('alpha-secret and beta-secret'), '[REDACTED] and [REDACTED]')
  d1Dup()
  assert.equal(s3.redact('alpha-secret and beta-secret'), 'alpha-secret and [REDACTED]')
  const st3 = s3.createStreamingRedactor()
  assert.equal(st3.push('alpha-secret beta-') + st3.push('secret') + st3.flush(), 'alpha-secret [REDACTED]')
  d2()
  assert.equal(s3.redact('beta-secret'), 'beta-secret')
  s3.addRedaction('gamma-secret')
  assert.equal(s3.redact('gamma-secret'), '[REDACTED]')
  s3.clear()
  assert.equal(s3.redact('gamma-secret'), 'gamma-secret')
})
