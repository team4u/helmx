import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { applyTextEdits, extractEditOperations, prepareEditArguments, type TextEditError } from '../src/text-edit.js'

type Ok<T extends { ok: boolean }> = Extract<T, { ok: true }>
type Err<T extends { ok: boolean }> = Extract<T, { ok: false }>

function expectOk<T extends { ok: boolean }>(res: T): Ok<T> {
  assert.equal(res.ok, true)
  return res as Ok<T>
}

function expectErr<T extends { ok: boolean; error: TextEditError }>(res: T, code: TextEditError['code']): Err<T> {
  assert.equal(res.ok, false)
  const errRes = res as Err<T>
  assert.equal(errRes.error.code, code)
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
    assert.equal(res.changed, true)
    assert.deepEqual(res.appliedSpans, [{ matchOffset: 6, replacedLength: 6, insertedLength: 17 }])

    const crlfRes = expectOk(applyTextEdits('line1\r\nline2\r\nline3\r\n', [{ oldText: 'line1\nline2', newText: 'L1\nL2\nL2b' }], { displayPath: 'win.txt' }))
    assert.equal(crlfRes.updatedContent, 'L1\r\nL2\r\nL2b\r\nline3\r\n')

    const noop = expectOk(applyTextEdits('same\r\n', [{ oldText: 'same', newText: 'same' }]))
    assert.equal(noop.changed, false)
    assert.equal(noop.updatedContent, 'same\r\n')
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

describe('text-edit: exact-only writes (normalization is diagnostic only)', () => {
  it('never writes through normalized matches: smart quotes, trailing whitespace and look-alikes are rejected with retryable real text', () => {
    const raw = 'const a = “hi”  \nconst b = 1\nconst c = 2  \n'
    const miss = expectErr(applyTextEdits(raw, [{ oldText: 'const a = "hi"', newText: 'const a = "bye"' }], { displayPath: 'notes/a.md' }), 'not_found')
    assert.equal(miss.error.editIndex, 0)
    const cm = miss.error.closestMatch!
    assert.equal(cm.normalizedMatch, true)
    assert.deepEqual([cm.line, cm.column, cm.endLine], [1, 11, 1])
    assert.deepEqual(cm.hints.map((h) => h.kind), ['smart_quote'])
    assert.ok(cm.hints[0]!.message.includes('U+201C LEFT DOUBLE QUOTATION MARK vs \"\\\"\" at col 11') && cm.hints[0]!.message.includes('line 1 col 11'), cm.hints[0]!.message)
    assert.equal(cm.fileText, 'const a = “hi”  ')
    assert.ok(miss.error.message.includes('Retry with oldText copied exactly from the file'))
    // The proposed real text is a directly retryable oldText.
    const retry = expectOk(applyTextEdits(raw, [{ oldText: cm.fileText!, newText: 'const a = "bye"' }], { displayPath: 'notes/a.md' }))
    assert.equal(retry.updatedContent, 'const a = "bye"\nconst b = 1\nconst c = 2  \n')

    // Trailing whitespace differences on either side are diagnosed, never written through.
    const trailing = expectErr(applyTextEdits('line1  \nline2   \nline3\n', [{ oldText: 'line1\nline2', newText: 'L1\nL2' }]), 'not_found').error.closestMatch!
    assert.deepEqual([trailing.line, trailing.endLine, trailing.fileText], [1, 2, 'line1  \nline2   '])
    assert.deepEqual(trailing.hints.map((h) => [h.kind, h.line]), [['trailing_whitespace', 1], ['trailing_whitespace', 2]])
    assert.ok(trailing.hints[0]!.message.includes('2 spaces that oldText lacks'))
    const extraNeedleWs = expectErr(applyTextEdits('line1\nline2\n', [{ oldText: 'line1  \nline2', newText: 'x' }]), 'not_found').error.closestMatch!
    assert.equal(extraNeedleWs.hints[0]!.kind, 'trailing_whitespace')
    assert.ok(extraNeedleWs.hints[0]!.message.includes('oldText ends with 2 spaces that the file line lacks'))

    // A stray `fuzzy` flag has no effect any more.
    expectErr(applyTextEdits(raw, [{ oldText: 'const a = "hi"', newText: 'x', fuzzy: true } as never]), 'not_found')
  })

  it('does not let `oldText: "user "` damage `userName`, and the replaceAll identifier guard sees real match boundaries', () => {
    const src = 'const user = 1\nconst userName = 2\nlet user = 3\n'
    // `user ` with the trailing space occurs exactly once: the write is exact and leaves `userName` untouched.
    const exact = expectOk(applyTextEdits(src, [{ oldText: 'user = 1', newText: 'account = 1' }]))
    assert.equal(exact.updatedContent, 'const account = 1\nconst userName = 2\nlet user = 3\n')
    assert.equal(exact.totalReplacements, 1)
    // Normalization used to trim the trailing space and hit `userName`; now the trimmed form is diagnosed as
    // embedded in `userName` with no standalone occurrence, and nothing is written.
    const trimmed = expectErr(applyTextEdits('const userName = 2\n', [{ oldText: 'user ', newText: 'person ' }]), 'not_found')
    const tm = trimmed.error.closestMatch!
    assert.equal(tm.normalizedMatch, true)
    assert.deepEqual(tm.hints.map((h) => [h.kind, h.line, h.column]), [['embedded_identifier', 1, 7], ['trailing_whitespace', 1, 11]])
    assert.ok(tm.hints[0]!.message.includes('embedded inside the identifier "userName" (line 1 col 7)'))
    assert.equal(tm.fileText, 'const userName = 2')
    // replaceAll guard: the match `user` is embedded in `userName` on line 2 — rejected unless allowEmbeddedMatch.
    const blocked = expectErr(applyTextEdits(src, [{ oldText: 'user', newText: 'account', replaceAll: true }]), 'embedded_match')
    assert.deepEqual([blocked.error.line, blocked.error.surroundingToken], [2, 'userName'])
    const allowed = expectOk(applyTextEdits(src, [{ oldText: 'user', newText: 'account', replaceAll: true, allowEmbeddedMatch: true }]))
    assert.equal(allowed.totalReplacements, 3)
    assert.ok(allowed.updatedContent.includes('const accountName = 2'))
  })

  it('diagnoses zero-width characters, NBSP / Unicode spaces, dashes and fullwidth forms with code points and line/column', () => {
    const secret = 'tok-secret-edit-777'
    const redact = (t: string) => t.replaceAll(secret, '[REDACTED]')
    const raw = `header\nconst key = "${secret}"\nconst\u200Bval = 42\nprice\u00A0=\u00A01\nrange: 1\u20132\nwidth: \uFF01\n`
    const zeroWidth = expectErr(applyTextEdits(raw, [{ oldText: `const key = "${secret}"\nconstval = 42`, newText: 'x' }], { displayPath: 'notes/inv.md', redact }), 'not_found')
    const cm = zeroWidth.error.closestMatch!
    assert.equal(cm.normalizedMatch, true)
    assert.equal(cm.line, 3)
    assert.deepEqual(cm.hints.map((h) => [h.kind, h.line]), [['zero_width', 3]])
    assert.ok(cm.hints[0]!.message.includes('U+200B ZERO WIDTH SPACE') && cm.hints[0]!.message.includes('line 3 col 6'))
    assert.ok(cm.unicodeClues.some((c) => c === 'zero_width'))
    assert.ok(cm.fileText!.includes('\u200B') && cm.fileText!.includes('[REDACTED]') && !cm.fileText!.includes(secret))
    assert.ok(!zeroWidth.error.message.includes(secret))
    // Without a secret in range the proposed real text is directly retryable.
    const plain = `header\nconst key = "k"\nconst\u200Bval = 42\nprice\u00A0=\u00A01\nrange: 1\u20132\nwidth: \uFF01\n`
    const plainCm = expectErr(applyTextEdits(plain, [{ oldText: 'const key = "k"\nconstval = 42', newText: 'x' }]), 'not_found').error.closestMatch!
    const retry = expectOk(applyTextEdits(plain, [{ oldText: plainCm.fileText!, newText: 'x' }]))
    assert.ok(retry.updatedContent.startsWith('header\nx\n'))

    const nbsp = expectErr(applyTextEdits(plain, [{ oldText: 'price = 1', newText: 'x' }]), 'not_found').error.closestMatch!
    assert.equal(nbsp.hints[0]!.kind, 'unicode_space')
    assert.ok(nbsp.hints[0]!.message.includes('U+00A0 NO-BREAK SPACE vs \" \" at col 6'), nbsp.hints[0]!.message)
    assert.equal(expectErr(applyTextEdits(plain, [{ oldText: 'range: 1-2', newText: 'x' }]), 'not_found').error.closestMatch!.hints[0]!.kind, 'dash')
    assert.equal(expectErr(applyTextEdits(plain, [{ oldText: 'width: !', newText: 'x' }]), 'not_found').error.closestMatch!.hints[0]!.kind, 'fullwidth')
    const ligature = expectErr(applyTextEdits('ﬁle ㎡\n', [{ oldText: 'file m2', newText: 'x' }]), 'not_found').error.closestMatch!
    assert.equal(ligature.hints[0]!.kind, 'nfkc')
  })

  it('reports indentation differences, caps hints at three, and stays quiet about noise', () => {
    const raw = 'a\n\tif (x) {\n\t\treturn 1\n\t}\nb\n'
    const indent = expectErr(applyTextEdits(raw, [{ oldText: '  if (x) {\n    return 1\n  }', newText: 'x' }]), 'not_found').error.closestMatch!
    assert.equal(indent.normalizedMatch, false)
    assert.deepEqual(indent.hints.map((h) => h.kind), ['indentation', 'indentation', 'indentation'])
    assert.equal(indent.hints.length, 3)
    assert.ok(indent.hints[0]!.message.includes('file has 1 tab, oldText has 2 spaces'))
    assert.equal(indent.fileText, '\tif (x) {\n\t\treturn 1\n\t}')

    // More than three differing lines are summarized, not enumerated.
    const many = Array.from({ length: 6 }, (_, i) => `line ${i + 1}  `).join('\n')
    const capped = expectErr(applyTextEdits(`${many}\n`, [{ oldText: many.replace(/  $/gm, ''), newText: 'x' }]), 'not_found').error.closestMatch!
    assert.equal(capped.hints.length, 3)
    assert.equal(capped.endLine, 6)
  })

  it('returns real text for similar (non-normalized) near misses and first-line anchors for multi-line misses', () => {
    const raw = 'const total = compute(items)\nexport default total\n'
    const similar = expectErr(applyTextEdits(raw, [{ oldText: 'const total = compute(thingz)', newText: 'x' }], { displayPath: 'sum.ts' }), 'not_found')
    const cm = similar.error.closestMatch!
    assert.equal(cm.normalizedMatch, false)
    assert.equal(cm.hints[0]!.kind, 'character')
    assert.ok(cm.hints[0]!.message.includes('the file has "items" (line 1 col 23) where oldText has "thingz"'))
    assert.equal(cm.fileText, 'const total = compute(items)')
    assert.ok(similar.error.message.includes('Closest match near line 1 differs from oldText') && similar.error.message.includes('Real file text of line 1'))
    assert.equal(expectOk(applyTextEdits(raw, [{ oldText: cm.fileText!, newText: 'x' }])).totalReplacements, 1)

    const multi = expectErr(applyTextEdits('alpha\nbeta one\ngamma\nbeta two\n', [{ oldText: 'beta\nsomething completely different', newText: 'x' }]), 'not_found')
    assert.deepEqual(multi.error.matchLines, [2, 4])
    assert.ok(multi.error.message.includes('The first line of oldText occurs at line 2, line 4'))

    const nothing = expectErr(applyTextEdits('alpha\n', [{ oldText: 'omega', newText: 'x' }]), 'not_found')
    assert.equal(nothing.error.closestMatch, undefined)
    assert.ok(nothing.error.message.includes('No similar text found'))
  })

  it('locates a fragment inside its file line, retains terminal newlines, and diagnoses large files', () => {
    const miss = (source: string, oldText: string) => expectErr(applyTextEdits(source, [{ oldText, newText: 'x' }]), 'not_found').error.closestMatch!
    const quote = miss('const name = “hi”\n', '"hi"')
    assert.equal(quote.column, 14)
    const ending = miss('a\nb\nc\n', 'a\nb  \n')
    assert.deepEqual([ending.line, ending.endLine, ending.fileText], [2, 2, 'a\nb\n'])
    assert.equal(miss('keep\n'.repeat(5010) + 'const num = 213\n', 'const num = 211').line, 5011)
  })

  it('redacts the entire snapshot before deriving any hint or excerpt, including multi-line differences', () => {
    const secret = 'private-section\r\nprivate-end'
    const redact = (s: string) => s.replaceAll(secret, '[REDACTED]')
    const source = `const name = "${secret}"\r\n`
    const err = expectErr(applyTextEdits(source, [{ oldText: 'const name = "other"', newText: 'x' }], { redact }), 'not_found').error
    assert.ok(!JSON.stringify(err).includes('private-'))
    assert.ok(err.message.includes('[REDACTED]'))
  })

  it('bounds the retryable text (lines and chars) after redaction', () => {
    const secret = '{{SECRET_longsecret1}}'
    const redact = (t: string) => t.replaceAll(secret, '[REDACTED]')
    const lines = Array.from({ length: 40 }, (_, i) => `row-${i + 1} ${secret}  `)
    const raw = `${lines.join('\n')}\n`
    const cm = expectErr(applyTextEdits(raw, [{ oldText: lines.join('\n').replace(/ {2}/g, ' '), newText: 'x' }], { redact }), 'not_found').error.closestMatch!
    assert.ok(cm.fileText!.endsWith('... (+20 more lines)'))
    assert.ok(!cm.fileText!.includes(secret) && cm.fileText!.includes('[REDACTED]'))
    const longCore = `x ${'y'.repeat(2_000)}`
    const cmLong = expectErr(applyTextEdits(`${longCore}  \nnext\n`, [{ oldText: `${longCore}\nnext`, newText: 'x' }]), 'not_found').error.closestMatch!
    assert.equal(cmLong.normalizedMatch, true)
    assert.ok(cmLong.fileText!.endsWith('...') && cmLong.fileText!.length <= 1_024 + 3)
    assert.deepEqual(cmLong.hints.map((h) => h.kind), ['trailing_whitespace'])
  })
})

describe('text-edit: ambiguity diagnostics with adaptive minimal distinguishing context', () => {
  it('proposes a unique oldText per occurrence (whole line first, then growing context) that retries successfully', () => {
    const raw = 'function a() {\n  return x\n}\nfunction b() {\n  return x\n}\n'
    const dup = expectErr(applyTextEdits(raw, [{ oldText: '  return x', newText: '  return y' }], { displayPath: 'f.ts' }), 'ambiguous')
    assert.deepEqual([dup.error.matchCount, dup.error.matchLines], [2, [2, 5]])
    assert.deepEqual(dup.error.matches, [
      { line: 2, endLine: 2, distinguishingOldText: 'function a() {\n  return x' },
      { line: 5, endLine: 5, distinguishingOldText: 'function b() {\n  return x' },
    ])
    assert.ok(dup.error.message.includes('Match 1 (line 2): retry with oldText "function a() {\\n  return x"'))
    const retry = expectOk(applyTextEdits(raw, [{ oldText: dup.error.matches![1]!.distinguishingOldText!, newText: 'function b() {\n  return y' }]))
    assert.equal(retry.updatedContent, 'function a() {\n  return x\n}\nfunction b() {\n  return y\n}\n')
    assert.equal(retry.totalReplacements, 1)

    // A unique single-line occurrence needs no growth.
    const once = expectErr(applyTextEdits('let n = 1\nlet n = 2\n', [{ oldText: 'let n = 1', newText: 'x' }, { oldText: 'let n', newText: 'let m' }]), 'ambiguous')
    assert.deepEqual(once.error.matches, [
      { line: 1, endLine: 1, distinguishingOldText: 'let n = 1' },
      { line: 2, endLine: 2, distinguishingOldText: 'let n = 2' },
    ])

    // Context must also disambiguate within the line itself (two needles on one unique line).
    const sameLine = expectErr(applyTextEdits('unique header\nf("a", "a")\n', [{ oldText: '"a"', newText: '"b"' }]), 'ambiguous')
    assert.deepEqual(sameLine.error.matches, [{ line: 2, endLine: 2 }, { line: 2, endLine: 2 }])
    assert.ok(sameLine.error.message.includes('not unique even with'))

    // Redaction applies to the proposed context; long contexts are clipped.
    const secret = '{{SECRET_ctxsecret9}}'
    const redact = (t: string) => t.replaceAll(secret, '[REDACTED]')
    const red = expectErr(applyTextEdits(`${secret} dup\nmid\n${secret} dup\n`, [{ oldText: 'dup', newText: 'x' }], { displayPath: 'd.md', redact }), 'ambiguous')
    assert.ok(red.error.matches![0]!.distinguishingOldText!.includes('[REDACTED]') && !red.error.message.includes(secret))
    assert.equal(red.error.matches!.length, 2)
  })

  it('combines both sides when neither alone can distinguish the target and keeps the original terminator', () => {
    const source = 'A\nX\nB\nC\nX\nD\nA\nX\nD\n'
    const { error } = expectErr(applyTextEdits(source, [{ oldText: 'X\n', newText: 'Y\n' }]), 'ambiguous')
    for (const { line, distinguishingOldText } of error.matches!) {
      assert.ok(distinguishingOldText && distinguishingOldText.includes('X\n'))
      const retry = expectOk(applyTextEdits(source, [{ oldText: distinguishingOldText, newText: distinguishingOldText.replace('X\n', 'Y\n') }]))
      assert.equal(retry.updatedContent.split('\n')[line - 1], 'Y')
    }
  })

  it('overlapping single-line occurrences are ambiguous and batches never overlap', () => {
    const overlapDup = expectErr(applyTextEdits('aaa\n', [{ oldText: 'aa', newText: 'bb' }]), 'ambiguous')
    assert.deepEqual([overlapDup.error.matchCount, overlapDup.error.matchLines], [2, [1, 1]])
    assert.equal(overlapDup.error.matches![0]!.distinguishingOldText, undefined)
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
})
