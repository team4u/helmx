import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { applyTextEdits, extractEditOperations, prepareEditArguments } from '../src/text-edit.js'

function expectOk<T extends { ok: boolean }>(res: T): Extract<T, { ok: true }> {
  assert.equal(res.ok, true)
  return res as Extract<T, { ok: true }>
}

function expectErr<T extends { ok: boolean; error?: { code: string } }>(res: T, code: string): Extract<T, { ok: false }> {
  assert.equal(res.ok, false)
  const errRes = res as Extract<T, { ok: false }>
  assert.equal((errRes as { error: { code: string } }).error.code, code)
  return errRes
}

describe('text-edit: argument repair & extraction', () => {
  it('repairs JSON-stringified and single-object edits while rejecting mixed or invalid shapes', () => {
    const fromJson = expectOk(extractEditOperations({ path: 'a.ts', edits: JSON.stringify([{ oldText: 'a', newText: 'b' }]) }))
    assert.deepEqual(fromJson.operations, [{ oldText: 'a', newText: 'b', replaceAll: false, allowEmbeddedMatch: false }])

    const fromSingleObj = prepareEditArguments({ path: 'a.ts', edits: { oldText: 'x', newText: 'y', replaceAll: true } }) as { edits?: unknown[] }
    assert.ok(Array.isArray(fromSingleObj.edits) && fromSingleObj.edits.length === 1)

    const mixed = expectErr(extractEditOperations({ path: 'a.ts', oldText: 'a', newText: 'b', edits: [{ oldText: 'c', newText: 'd' }] }), 'invalid_args')
    assert.ok(mixed.error.message.includes('not both'))
    expectErr(extractEditOperations({ path: 'a.ts', edits: [] }), 'invalid_args')
    expectErr(extractEditOperations({ path: 'a.ts', oldText: '', newText: 'x' }), 'invalid_args')
  })

  it('rejects invalid operations passed directly to applyTextEdits with structured invalid_args', () => {
    expectErr(applyTextEdits('hello', []), 'invalid_args')
    assert.equal(expectErr(applyTextEdits('hello', [{ oldText: '', newText: 'x' }]), 'invalid_args').error.editIndex, 0)
    assert.equal(expectErr(applyTextEdits('hello', [{ oldText: 'hello', newText: 'hi' }, { oldText: 'x', newText: 123 as unknown as string }]), 'invalid_args').error.editIndex, 1)
  })
})

describe('text-edit: BOM, mixed EOLs, and snapshot-based batching', () => {
  it('preserves UTF-8 BOM and untouched per-line mixed CRLF/LF/CR separators', () => {
    const res = expectOk(applyTextEdits('\uFEFFfirst\r\nsecond\nthird\rfourth\r\n', [{ oldText: 'second', newText: 'SECOND_A\nSECOND_B' }], { displayPath: 'mixed.txt' }))
    assert.equal(res.updatedContent, '\uFEFFfirst\r\nSECOND_A\nSECOND_B\nthird\rfourth\r\n')
    assert.equal(res.totalReplacements, 1)
    assert.deepEqual(res.appliedSpans, [{ matchOffset: 6, replacedLength: 6, insertedLength: 17 }])

    const crlfRes = expectOk(applyTextEdits('line1\r\nline2\r\nline3\r\n', [{ oldText: 'line1\nline2', newText: 'L1\nL2\nL2b' }], { displayPath: 'win.txt' }))
    assert.equal(crlfRes.updatedContent, 'L1\r\nL2\r\nL2b\r\nline3\r\n')
  })

  it('evaluates batch edits against the original snapshot and rejects overlapping replacements', () => {
    const overlap = expectErr(applyTextEdits('alpha beta gamma\n', [{ oldText: 'alpha beta', newText: 'A' }, { oldText: 'beta gamma', newText: 'B' }], { displayPath: 'notes/overlap.md' }), 'overlap')
    assert.deepEqual([overlap.error.editIndex, overlap.error.conflictingEditIndex], [0, 1])
    assert.ok(overlap.error.message.includes('notes/overlap.md') && overlap.error.message.includes('overlap'))

    const batch = expectOk(applyTextEdits('first\nmiddle\nlast\n', [{ oldText: 'last', newText: 'LAST' }, { oldText: 'first', newText: 'FIRST' }], { displayPath: 'order.txt' }))
    assert.equal(batch.updatedContent, 'FIRST\nmiddle\nLAST\n')
    assert.equal(batch.totalReplacements, 2)
    assert.deepEqual(batch.appliedSpans.map((s) => s.matchOffset), [0, 13])
  })
})

describe('text-edit: fuzzy mode toggle and NFKC boundary protection', () => {
  it('defaults to exact-only matching (fuzzy: false) and supports explicit opt-in and per-item override', () => {
    const raw = 'const a = “hi”  \nconst b = 1\nconst c = 2  \n'
    const strict = expectErr(applyTextEdits(raw, [{ oldText: 'const a = "hi"', newText: 'const a = "bye"' }], { displayPath: 'notes/a.md' }), 'not_found')
    assert.equal(strict.error.editIndex, 0)
    assert.equal(strict.error.closestMatch?.line, 1)
    assert.ok(strict.error.closestMatch?.unicodeClues.some((c) => c.includes('smart-quote')))

    const fuzzyOk = expectOk(applyTextEdits(raw, [{ oldText: 'const a = "hi"', newText: 'const a = "bye"' }, { oldText: 'const b = 1', newText: 'const b = 10' }], { displayPath: 'fuzzy.ts', fuzzy: true }))
    assert.equal(fuzzyOk.updatedContent, 'const a = "bye"  \nconst b = 10\nconst c = 2  \n')

    expectErr(applyTextEdits(raw, [{ oldText: 'const a = "hi"', newText: 'const a = "bye"', fuzzy: false }], { displayPath: 'fuzzy.ts', fuzzy: true }), 'not_found')
  })

  it('protects NFKC ligature and unit boundaries in fuzzy mode', () => {
    const ligature = 'ﬁle ㎡\n'
    for (const needle of ['f', 'i', '2']) {
      assert.equal(applyTextEdits(ligature, [{ oldText: needle, newText: 'X' }], { fuzzy: true }).ok, false, `partial NFKC match for "${needle}"`)
    }
    assert.equal(expectOk(applyTextEdits(ligature, [{ oldText: 'm2', newText: 'sqm' }], { fuzzy: true })).updatedContent, 'ﬁle sqm\n')
  })
})

describe('text-edit: replaceAll identifier guard & structured diagnostics', () => {
  it('blocks embedded identifier matches on replaceAll unless allowEmbeddedMatch is true', () => {
    const raw = 'const x: Context = createContext()\nconst y: Context = defaultContext()\n'
    const blocked = expectErr(applyTextEdits(raw, [{ oldText: 'Context', newText: 'AppContext', replaceAll: true }], { displayPath: 'ctx.ts' }), 'embedded_match')
    assert.deepEqual([blocked.error.editIndex, blocked.error.line, blocked.error.surroundingToken], [0, 1, 'createContext'])
    assert.ok(blocked.error.message.includes('allowEmbeddedMatch: true'))

    const allowed = expectOk(applyTextEdits(raw, [{ oldText: 'Context', newText: 'AppContext', replaceAll: true, allowEmbeddedMatch: true }], { displayPath: 'ctx.ts' }))
    assert.equal(allowed.totalReplacements, 4)
    assert.equal(allowed.updatedContent, 'const x: AppContext = createAppContext()\nconst y: AppContext = defaultAppContext()\n')
  })

  it('returns structured ambiguous match lines/counts and redacted diagnostics', () => {
    const secret = 'tok-secret-edit-777'
    const redact = (t: string) => t.replaceAll(secret, '[REDACTED]')

    const dup = expectErr(
      applyTextEdits(`head\n${secret} dupBlock()\nendA\nmid\n${secret} dupBlock()\nendB\n`, [{ oldText: `${secret} dupBlock()`, newText: 'x' }], { displayPath: 'notes/dup.md', redact }),
      'ambiguous',
    )
    assert.deepEqual([dup.error.editIndex, dup.error.matchCount, dup.error.matchLines], [0, 2, [2, 5]])
    assert.ok(dup.error.message.includes('notes/dup.md') && dup.error.message.includes('appeared 2 times') && dup.error.message.includes('[REDACTED]') && !dup.error.message.includes(secret))

    const overlapDup = expectErr(applyTextEdits('aaa\n', [{ oldText: 'aa', newText: 'bb' }]), 'ambiguous')
    assert.deepEqual([overlapDup.error.matchCount, overlapDup.error.matchLines], [2, [1, 1]])

    const missing = expectErr(
      applyTextEdits(`header\nconst key = "${secret}"\nconst\u200Bval = 42\n`, [{ oldText: `const key = "${secret}"\nconstval = 42`, newText: 'x' }], { displayPath: 'notes/inv.md', redact, fuzzy: true }),
      'not_found',
    )
    assert.equal(missing.error.closestMatch?.line, 3)
    assert.ok(missing.error.closestMatch?.unicodeClues.some((c) => c.includes('zero-width')) && !missing.error.message.includes(secret))
  })
})
