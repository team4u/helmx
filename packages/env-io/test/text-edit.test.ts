/**
 * Unit tests for `@helmx/env-io` pure text-edit engine (`text-edit.ts`):
 * - `prepareEditArguments` & `extractEditOperations` normalization, repair, and mutual-exclusivity errors;
 * - UTF-8 BOM and per-line mixed `\r\n` / `\n` / `\r` separator preservation;
 * - exact-only default (`fuzzy: false`) vs explicit opt-in (`fuzzy: true`) and per-operation `op.fuzzy` override;
 * - NFKC ligature/unit boundary protection (`ﬁ`, `㎡`), trailing-whitespace preservation, and Unicode identifier guard;
 * - atomic snapshot batch replacements, overlap rejection, and structured redacted diagnostics (`not_found`,
 *   `ambiguous`, `overlap`, `embedded_match`, `invalid_args`).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import {
  applyTextEdits,
  extractEditOperations,
  prepareEditArguments,
} from '../src/text-edit.js'

describe('text-edit: argument repair & extraction', () => {
  it('repairs JSON-stringified and single-object edits while rejecting mixed or invalid shapes', () => {
    const fromJson = extractEditOperations({
      path: 'a.ts',
      edits: JSON.stringify([{ oldText: 'a', newText: 'b' }]),
    })
    assert.equal(fromJson.ok, true)
    if (fromJson.ok) {
      assert.deepEqual(fromJson.operations, [
        { oldText: 'a', newText: 'b', replaceAll: false, allowEmbeddedMatch: false },
      ])
    }

    const fromSingleObj = prepareEditArguments({
      path: 'a.ts',
      edits: { oldText: 'x', newText: 'y', replaceAll: true },
    }) as { edits?: unknown[] }
    assert.ok(Array.isArray(fromSingleObj.edits) && fromSingleObj.edits.length === 1)

    const mixed = extractEditOperations({
      path: 'a.ts',
      oldText: 'a',
      newText: 'b',
      edits: [{ oldText: 'c', newText: 'd' }],
    })
    assert.equal(mixed.ok, false)
    if (!mixed.ok) {
      assert.equal(mixed.error.code, 'invalid_args')
      assert.ok(mixed.error.message.includes('not both'))
    }

    const emptyEdits = extractEditOperations({ path: 'a.ts', edits: [] })
    assert.equal(emptyEdits.ok, false)
    if (!emptyEdits.ok) assert.equal(emptyEdits.error.code, 'invalid_args')

    const emptyOld = extractEditOperations({ path: 'a.ts', oldText: '', newText: 'x' })
    assert.equal(emptyOld.ok, false)
    if (!emptyOld.ok) assert.equal(emptyOld.error.code, 'invalid_args')
  })

  it('rejects invalid operations passed directly to applyTextEdits with structured invalid_args', () => {
    const empty = applyTextEdits('hello', [])
    assert.equal(empty.ok, false)
    if (!empty.ok) assert.equal(empty.error.code, 'invalid_args')

    const badOld = applyTextEdits('hello', [{ oldText: '', newText: 'x' }])
    assert.equal(badOld.ok, false)
    if (!badOld.ok) {
      assert.equal(badOld.error.code, 'invalid_args')
      assert.equal(badOld.error.editIndex, 0)
    }

    const badSecond = applyTextEdits('hello', [
      { oldText: 'hello', newText: 'hi' },
      { oldText: 'x', newText: 123 as unknown as string },
    ])
    assert.equal(badSecond.ok, false)
    if (!badSecond.ok) {
      assert.equal(badSecond.error.code, 'invalid_args')
      assert.equal(badSecond.error.editIndex, 1)
    }
  })
})

describe('text-edit: BOM, mixed EOLs, and snapshot-based batching', () => {
  it('preserves UTF-8 BOM and untouched per-line mixed CRLF/LF/CR separators', () => {
    const raw = '\uFEFFfirst\r\nsecond\nthird\rfourth\r\n'
    const res = applyTextEdits(
      raw,
      [{ oldText: 'second', newText: 'SECOND_A\nSECOND_B' }],
      { displayPath: 'mixed.txt' },
    )
    assert.equal(res.ok, true)
    if (res.ok) {
      assert.equal(res.updatedContent, '\uFEFFfirst\r\nSECOND_A\nSECOND_B\nthird\rfourth\r\n')
      assert.equal(res.totalReplacements, 1)
      assert.deepEqual(res.appliedSpans, [{ matchOffset: 6, replacedLength: 6, insertedLength: 17 }])
    }

    const crlfRaw = 'line1\r\nline2\r\nline3\r\n'
    const crlfRes = applyTextEdits(
      crlfRaw,
      [{ oldText: 'line1\nline2', newText: 'L1\nL2\nL2b' }],
      { displayPath: 'win.txt' },
    )
    assert.equal(crlfRes.ok, true)
    if (crlfRes.ok) {
      assert.equal(crlfRes.updatedContent, 'L1\r\nL2\r\nL2b\r\nline3\r\n')
    }
  })

  it('evaluates batch edits against the original snapshot and rejects overlapping replacements', () => {
    const raw = 'alpha beta gamma\n'
    const overlap = applyTextEdits(
      raw,
      [
        { oldText: 'alpha beta', newText: 'A' },
        { oldText: 'beta gamma', newText: 'B' },
      ],
      { displayPath: 'notes/overlap.md' },
    )
    assert.equal(overlap.ok, false)
    if (!overlap.ok) {
      assert.equal(overlap.error.code, 'overlap')
      assert.equal(overlap.error.editIndex, 0)
      assert.equal(overlap.error.conflictingEditIndex, 1)
      assert.ok(overlap.error.message.includes('notes/overlap.md'))
      assert.ok(overlap.error.message.includes('overlap'))
    }

    // Disjoint out-of-order batch edits apply atomically in one pass.
    const batch = applyTextEdits(
      'first\nmiddle\nlast\n',
      [
        { oldText: 'last', newText: 'LAST' },
        { oldText: 'first', newText: 'FIRST' },
      ],
      { displayPath: 'order.txt' },
    )
    assert.equal(batch.ok, true)
    if (batch.ok) {
      assert.equal(batch.updatedContent, 'FIRST\nmiddle\nLAST\n')
      assert.equal(batch.totalReplacements, 2)
      // appliedSpans are sorted ascending by original offset.
      assert.equal(batch.appliedSpans[0]!.matchOffset, 0)
      assert.equal(batch.appliedSpans[1]!.matchOffset, 13)
    }
  })
})

describe('text-edit: fuzzy mode toggle and NFKC boundary protection', () => {
  it('defaults to exact-only matching (fuzzy: false) and supports explicit opt-in and per-item override', () => {
    const raw = 'const a = “hi”  \nconst b = 1\nconst c = 2  \n'

    // Default fuzzy: false rejects smart quotes.
    const strict = applyTextEdits(
      raw,
      [{ oldText: 'const a = "hi"', newText: 'const a = "bye"' }],
      { displayPath: 'notes/a.md' },
    )
    assert.equal(strict.ok, false)
    if (!strict.ok) {
      assert.equal(strict.error.code, 'not_found')
      assert.equal(strict.error.editIndex, 0)
      assert.ok(strict.error.closestMatch !== undefined)
      assert.equal(strict.error.closestMatch.line, 1)
      assert.ok(strict.error.closestMatch.unicodeClues.some((c) => c.includes('smart-quote')))
    }

    // Opt-in fuzzy: true succeeds and preserves trailing whitespace & exact sibling edit.
    const fuzzyOk = applyTextEdits(
      raw,
      [
        { oldText: 'const a = "hi"', newText: 'const a = "bye"' },
        { oldText: 'const b = 1', newText: 'const b = 10' },
      ],
      { displayPath: 'fuzzy.ts', fuzzy: true },
    )
    assert.equal(fuzzyOk.ok, true)
    if (fuzzyOk.ok) {
      assert.equal(fuzzyOk.updatedContent, 'const a = "bye"  \nconst b = 10\nconst c = 2  \n')
    }

    // Per-item op.fuzzy: false overrides options.fuzzy: true.
    const perItemStrict = applyTextEdits(
      raw,
      [{ oldText: 'const a = "hi"', newText: 'const a = "bye"', fuzzy: false }],
      { displayPath: 'fuzzy.ts', fuzzy: true },
    )
    assert.equal(perItemStrict.ok, false)
    if (!perItemStrict.ok) assert.equal(perItemStrict.error.code, 'not_found')
  })

  it('protects NFKC ligature and unit boundaries in fuzzy mode', () => {
    const ligature = 'ﬁle ㎡\n'
    for (const needle of ['f', 'i', '2']) {
      const res = applyTextEdits(ligature, [{ oldText: needle, newText: 'X' }], { fuzzy: true })
      assert.equal(res.ok, false, `partial NFKC match for "${needle}" must be rejected`)
    }
    const full = applyTextEdits(ligature, [{ oldText: 'm2', newText: 'sqm' }], { fuzzy: true })
    assert.equal(full.ok, true)
    if (full.ok) assert.equal(full.updatedContent, 'ﬁle sqm\n')
  })
})

describe('text-edit: replaceAll identifier guard & structured diagnostics', () => {
  it('blocks embedded identifier matches on replaceAll unless allowEmbeddedMatch is true', () => {
    const raw = 'const x: Context = createContext()\nconst y: Context = defaultContext()\n'
    const blocked = applyTextEdits(
      raw,
      [{ oldText: 'Context', newText: 'AppContext', replaceAll: true }],
      { displayPath: 'ctx.ts' },
    )
    assert.equal(blocked.ok, false)
    if (!blocked.ok) {
      assert.equal(blocked.error.code, 'embedded_match')
      assert.equal(blocked.error.editIndex, 0)
      assert.equal(blocked.error.line, 1)
      assert.equal(blocked.error.surroundingToken, 'createContext')
      assert.ok(blocked.error.message.includes('allowEmbeddedMatch: true'))
    }

    const allowed = applyTextEdits(
      raw,
      [{ oldText: 'Context', newText: 'AppContext', replaceAll: true, allowEmbeddedMatch: true }],
      { displayPath: 'ctx.ts' },
    )
    assert.equal(allowed.ok, true)
    if (allowed.ok) {
      assert.equal(allowed.totalReplacements, 4)
      assert.equal(
        allowed.updatedContent,
        'const x: AppContext = createAppContext()\nconst y: AppContext = defaultAppContext()\n',
      )
    }
  })

  it('returns structured ambiguous match lines/counts and redacted diagnostics', () => {
    const secret = 'tok-secret-edit-777'
    const redact = (t: string) => t.replaceAll(secret, '[REDACTED]')

    const dupContent = `head\n${secret} dupBlock()\nendA\nmid\n${secret} dupBlock()\nendB\n`
    const dup = applyTextEdits(
      dupContent,
      [{ oldText: `${secret} dupBlock()`, newText: 'x' }],
      { displayPath: 'notes/dup.md', redact },
    )
    assert.equal(dup.ok, false)
    if (!dup.ok) {
      assert.equal(dup.error.code, 'ambiguous')
      assert.equal(dup.error.editIndex, 0)
      assert.equal(dup.error.matchCount, 2)
      assert.deepEqual(dup.error.matchLines, [2, 5])
      assert.ok(dup.error.message.includes('notes/dup.md'))
      assert.ok(dup.error.message.includes('appeared 2 times'))
      assert.ok(dup.error.message.includes('[REDACTED]'))
      assert.ok(!dup.error.message.includes(secret))
    }

    // Overlapping occurrences when replaceAll is false must report ambiguity (step by 1).
    const overlapDup = applyTextEdits('aaa\n', [{ oldText: 'aa', newText: 'bb' }])
    assert.equal(overlapDup.ok, false)
    if (!overlapDup.ok) {
      assert.equal(overlapDup.error.code, 'ambiguous')
      assert.equal(overlapDup.error.matchCount, 2)
      assert.deepEqual(overlapDup.error.matchLines, [1, 1])
    }

    const withInvisible = `header\nconst key = "${secret}"\nconst\u200Bval = 42\n`
    const missing = applyTextEdits(
      withInvisible,
      [{ oldText: `const key = "${secret}"\nconstval = 42`, newText: 'x' }],
      { displayPath: 'notes/inv.md', redact, fuzzy: true },
    )
    assert.equal(missing.ok, false)
    if (!missing.ok) {
      assert.equal(missing.error.code, 'not_found')
      assert.equal(missing.error.closestMatch?.line, 3)
      assert.ok(missing.error.closestMatch?.unicodeClues.some((c) => c.includes('zero-width')))
      assert.ok(!missing.error.message.includes(secret))
    }
  })
})
