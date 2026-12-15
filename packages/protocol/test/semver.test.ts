import { describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { SemverFormatError, compareStrictSemver, isStrictSemver, parseStrictSemver, stripSemverVPrefix } from '../src/index.js'

describe('strict semver contract', () => {
  it('validates and parses valid/invalid semver strings', () => {
    const valid = ['0.0.0', '1.2.3', '24.12.0', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-0.3.7', '1.0.0-x.7.z.92', '1.0.0-alpha+build.123', '1.0.0+build.001']
    const invalid = ['', '1', '1.2', '1.2.3.4', 'v1.2.3', 'V1.2.3', ' 1.2.3', '1.2.3 ', '01.2.3', '1.02.3', '1.2.03', '1.2.3-01', '1.2.3-+bad_build', '1.2.3+bad_build', 'latest', '1.2.3-beta..1']
    for (const text of valid) {
      assert.equal(isStrictSemver(text), true, text)
      const parsed = parseStrictSemver(text)
      assert.ok(parsed !== null && parsed.core.length === 3 && parsed.core.every((n) => Number.isInteger(n) && n >= 0))
    }
    for (const text of invalid) {
      assert.equal(isStrictSemver(text), false, text)
      assert.equal(parseStrictSemver(text), null, text)
    }
  })

  it('compares full precedence matrix, numeric prerelease, build metadata exclusion, and rejects invalid input', () => {
    const ordered = [
      '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11',
      '1.0.0-rc.1', '1.0.0', '1.0.1', '1.2.0', '1.10.0', '2.0.0', '24.12.0',
    ]
    for (let i = 0; i < ordered.length; i += 1) {
      for (let j = 0; j < ordered.length; j += 1) {
        assert.equal(compareStrictSemver(ordered[i]!, ordered[j]!), i < j ? -1 : i > j ? 1 : 0)
      }
    }
    for (const [a, b, expected] of [
      ['1.0.0-alpha.2', '1.0.0-alpha.11', -1], ['1.0.0+build.123', '1.0.0+build.456', 0],
      ['1.0.0+sha.a1b2c3', '1.0.0', 0], ['1.0.0-rc.1+b1', '1.0.0-rc.2+b2', -1],
      ['1.0.1+a', '1.0.0+b', 1], ['1.0.0-alpha', '1.0.0-alpha.1', -1],
    ] as const) {
      assert.equal(compareStrictSemver(a, b), expected)
    }
    for (const bad of ['1.2', 'v1.2.3', 'latest', '']) {
      assert.throws(() => compareStrictSemver(bad, '1.0.0'), SemverFormatError)
      assert.throws(() => compareStrictSemver('1.0.0', bad), SemverFormatError)
      assert.throws(() => compareStrictSemver(bad, bad), (err: unknown) => err instanceof SemverFormatError && /"[\s\S]*"/.test(err.message))
    }
  })

  it('strips single leading v/V prefix and trims whitespace', () => {
    for (const [raw, expected] of [
      ['1.2.3', '1.2.3'], ['  1.2.3  ', '1.2.3'], ['v1.2.3', '1.2.3'], ['V1.2.3', '1.2.3'],
      [' v1.2.3-rc.1 ', '1.2.3-rc.1'], ['vv1.2.3', 'v1.2.3'], ['', ''],
    ] as const) {
      assert.equal(stripSemverVPrefix(raw), expected)
    }
  })
})
