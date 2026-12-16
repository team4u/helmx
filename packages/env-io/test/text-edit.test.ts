import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { applyTextEdits, extractEditOperations, prepareEditArguments, type TextEditError } from '../src/text-edit.js'

const LINE_OPS = { allowLineOperations: true } as const
const REV = 'a'.repeat(64)

type Ok<T extends { ok: boolean }> = Extract<T, { ok: true }>

function expectOk<T extends { ok: boolean }>(res: T): Ok<T> {
  assert.equal(res.ok, true)
  return res as Ok<T>
}

function expectErr(res: { ok: boolean }, code: TextEditError['code']): { ok: false; error: TextEditError } {
  assert.equal(res.ok, false)
  const errRes = res as { ok: false; error: TextEditError }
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

  it('extracts the four edit forms (top-level or edits[]), requires a snapshot revision for line-number edits, and rejects mixing', () => {
    const single = expectOk(extractEditOperations({ path: 'a.ts', revision: REV, start: 2, end: 3, newText: 'x\n' }))
    assert.deepEqual(single.operations, [{ start: 2, end: 3, newText: 'x\n' }])
    assert.equal(single.revision, REV)
    const batch = expectOk(extractEditOperations({
      path: 'a.ts', artifact: true, revision: REV,
      edits: [{ before: 1, text: 'hdr\n' }, { after: 2, text: 'tail' }, { start: 1, end: 1, oldText: 'a', newText: 'b', replaceAll: true }, { oldText: 'c', newText: 'd' }],
    }))
    assert.deepEqual(batch.operations, [
      { before: 1, text: 'hdr\n' },
      { after: 2, text: 'tail' },
      { start: 1, end: 1, oldText: 'a', newText: 'b', replaceAll: true, allowEmbeddedMatch: false },
      { oldText: 'c', newText: 'd', replaceAll: false, allowEmbeddedMatch: false },
    ])

    // revision: mandatory with line numbers, 64 lowercase hex whenever present, optional otherwise.
    assert.ok(expectErr(extractEditOperations({ path: 'a.ts', edits: [{ before: 1, text: 'x' }] }), 'invalid_args').error.message.includes('revision'))
    for (const bad of ['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), 42, ` ${REV}`, `${REV}\n`]) {
      expectErr(extractEditOperations({ path: 'a.ts', revision: bad, oldText: 'a', newText: 'b' } as never), 'invalid_args')
    }
    assert.equal(expectOk(extractEditOperations({ path: 'a.ts', revision: REV, oldText: 'a', newText: 'b' })).revision, REV)
    assert.equal(expectOk(extractEditOperations({ path: 'a.ts', oldText: 'a', newText: 'b' })).revision, undefined)

    // prepareEditArguments wraps a single-object edits of every form (also JSON-stringified); non-edit objects are left alone.
    for (const item of [{ after: 1, text: 'x' }, { start: 1, end: 1, newText: '' }, { start: 1, end: 2, oldText: 'a', newText: 'b' }]) {
      const wrapped = prepareEditArguments({ path: 'a.ts', revision: REV, edits: item }) as { edits?: unknown[] }
      assert.ok(Array.isArray(wrapped.edits) && wrapped.edits.length === 1)
    }
    assert.deepEqual(expectOk(extractEditOperations({ path: 'a.ts', revision: REV, edits: JSON.stringify({ start: 1, end: 1, newText: '' }) })).operations, [{ start: 1, end: 1, newText: '' }])
    assert.deepEqual((prepareEditArguments({ path: 'a.ts', edits: { path: 'other.ts' } }) as { edits: unknown }).edits, { path: 'other.ts' })

    // Strict mutual exclusion of the four forms.
    const mix = expectErr(extractEditOperations({ path: 'a.ts', revision: REV, start: 1, end: 2, before: 1, text: 'x' }), 'invalid_args')
    assert.ok(mix.error.message.includes('{start, end} cannot be combined with {before, text}'), mix.error.message)
    const rangeMix = expectErr(extractEditOperations({ path: 'a.ts', revision: REV, edits: [{ start: 1, end: 2, oldText: 'a', newText: 'b', text: 'c' }] }), 'invalid_args')
    assert.ok(rangeMix.error.message.includes('{oldText, newText, start, end} cannot be combined with {text}'), rangeMix.error.message)
    assert.equal(rangeMix.error.editIndex, 0)
    for (const item of [
      { before: 1, after: 2, text: 'x' },
      { text: 'x' },
      { before: 1, text: '' },
      { before: 0, text: 'x' },
      { after: 1.5, text: 'x' },
      { after: '2', text: 'x' },
      { start: 3, end: 2, newText: 'x' },
      { start: 1, newText: 'x' },
      { end: 2, newText: 'x' },
      { start: 1, end: 2 },
      { start: 1, end: 2, newText: 'x', replaceAll: true },
      { start: 1, end: 2, newText: 'x', allowEmbeddedMatch: false },
      { start: 1, end: 2, oldText: '', newText: 'x' },
      { start: 1, end: 2, oldText: 'a', newText: 'b', replaceAll: 'yes' },
      { start: 1, end: 2, oldText: 'a', newText: 'b', before: 1 },
      { oldText: 'a', newText: 'b', text: 'c' },
    ]) {
      const err = expectErr(extractEditOperations({ path: 'a.ts', revision: REV, edits: [item, { oldText: 'ok', newText: 'ok' }] } as never), 'invalid_args')
      assert.equal(err.error.editIndex, 0, JSON.stringify(item))
    }
    assert.equal(expectErr(extractEditOperations({ path: 'a.ts', revision: REV, edits: [{ before: 1, text: 'x' }, 'nope'] }), 'invalid_args').error.editIndex, 1)
    expectErr(extractEditOperations({ path: 'a.ts', revision: REV, before: 1, text: 'x', edits: [{ oldText: 'a', newText: 'b' }] }), 'invalid_args')
  })

  it('applyTextEdits rejects line-number operations unless the caller opts in (the scoped-fs / Notes path stays text-only)', () => {
    const lineOps = [[{ start: 1, end: 1, newText: 'x' }], [{ before: 1, text: 'x' }], [{ after: 1, text: 'x' }], [{ start: 1, end: 1, oldText: 'a', newText: 'b' }]] as const
    for (const ops of lineOps) {
      const gated = expectErr(applyTextEdits('a\nb\n', ops as never), 'invalid_args')
      assert.equal(gated.error.editIndex, 0)
      assert.ok(gated.error.message.includes('line-number edits (start/end/before/after) are not allowed here'), gated.error.message)
      assert.equal(expectOk(applyTextEdits('a\nb\n', ops as never, LINE_OPS)).ok, true)
    }
    const mixed = expectErr(applyTextEdits('a\nb\n', [{ oldText: 'a', newText: 'A' }, { after: 1, text: 'x' }] as never), 'invalid_args')
    assert.equal(mixed.error.editIndex, 1)
    // Direct operations of the new forms get the same structured invalid_args as extracted ones.
    assert.equal(expectErr(applyTextEdits('a\n', [{ before: 1, text: '' }], LINE_OPS), 'invalid_args').error.editIndex, 0)
    assert.ok(expectErr(applyTextEdits('a\n', [{ start: 1, end: 1, newText: 'x', text: 'y' }], LINE_OPS), 'invalid_args').error.message.includes('cannot be combined'))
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

    for (const unknown of [{ path: 'b.ts' }, { revision: REV }, { extra: true }]) {
      expectErr(extractEditOperations({ path: 'a.ts', edits: [{ oldText: 'abc', newText: 'def', ...unknown }] }), 'invalid_args')
    }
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

describe('text-edit: {start, end, newText} whole-line replacement', () => {
  it('replaces whole lines ("" deletes), keeps mid-file blocks terminated and preserves the file\'s EOF newline state; an empty file is one empty line', () => {
    const src = 'l1\nl2\nl3\nl4\n'
    const mid = expectOk(applyTextEdits(src, [{ start: 2, end: 3, newText: 'L2\nL2b\nL3' }], LINE_OPS))
    assert.equal(mid.updatedContent, 'l1\nL2\nL2b\nL3\nl4\n')
    assert.equal(mid.lfUpdated, 'l1\nL2\nL2b\nL3\nl4\n')
    assert.equal(mid.totalReplacements, 1)
    assert.deepEqual(mid.appliedSpans, [{ matchOffset: 3, replacedLength: 6, insertedLength: 10 }])
    const del = expectOk(applyTextEdits(src, [{ start: 2, end: 3, newText: '' }], LINE_OPS))
    assert.equal(del.updatedContent, 'l1\nl4\n')
    assert.deepEqual(del.appliedSpans, [{ matchOffset: 3, replacedLength: 6, insertedLength: 0 }])

    // EOF with a final newline: an unterminated block still ends with a newline; an explicit one is honored.
    assert.equal(expectOk(applyTextEdits(src, [{ start: 3, end: 4, newText: 'L3' }], LINE_OPS)).updatedContent, 'l1\nl2\nL3\n')
    assert.equal(expectOk(applyTextEdits(src, [{ start: 4, end: 4, newText: 'L4\n' }], LINE_OPS)).updatedContent, 'l1\nl2\nl3\nL4\n')
    // EOF without a final newline: preserved unless the text terminates explicitly; mid-file stays terminated.
    const noEol = 'l1\nl2\nl3'
    assert.equal(expectOk(applyTextEdits(noEol, [{ start: 3, end: 3, newText: 'L3' }], LINE_OPS)).updatedContent, 'l1\nl2\nL3')
    assert.equal(expectOk(applyTextEdits(noEol, [{ start: 3, end: 3, newText: 'L3\n' }], LINE_OPS)).updatedContent, 'l1\nl2\nL3\n')
    assert.equal(expectOk(applyTextEdits(noEol, [{ start: 2, end: 2, newText: 'L2' }], LINE_OPS)).updatedContent, 'l1\nL2\nl3')

    // Deleting the last line / every line, replacing the whole file, and noop detection.
    assert.equal(expectOk(applyTextEdits(src, [{ start: 4, end: 4, newText: '' }], LINE_OPS)).updatedContent, 'l1\nl2\nl3\n')
    const all = expectOk(applyTextEdits(src, [{ start: 1, end: 4, newText: '' }], LINE_OPS))
    assert.equal(all.updatedContent, ''); assert.equal(all.changed, true)
    assert.equal(expectOk(applyTextEdits(src, [{ start: 1, end: 4, newText: 'only\n' }], LINE_OPS)).updatedContent, 'only\n')
    const noop = expectOk(applyTextEdits(src, [{ start: 2, end: 3, newText: 'l2\nl3\n' }], LINE_OPS))
    assert.equal(noop.changed, false); assert.equal(noop.updatedContent, src)

    // Empty file = one empty (unterminated) line; a lone newline = one empty terminated line; trailing blank lines are real lines.
    assert.equal(expectOk(applyTextEdits('', [{ start: 1, end: 1, newText: 'x' }], LINE_OPS)).updatedContent, 'x')
    assert.equal(expectOk(applyTextEdits('', [{ start: 1, end: 1, newText: 'x\n' }], LINE_OPS)).updatedContent, 'x\n')
    const emptyDel = expectOk(applyTextEdits('', [{ start: 1, end: 1, newText: '' }], LINE_OPS))
    assert.equal(emptyDel.changed, false); assert.deepEqual(emptyDel.appliedSpans, [{ matchOffset: 0, replacedLength: 0, insertedLength: 0 }])
    assert.equal(expectOk(applyTextEdits('\n', [{ start: 1, end: 1, newText: 'x' }], LINE_OPS)).updatedContent, 'x\n')
    assert.equal(expectOk(applyTextEdits('a\n\n\n', [{ start: 2, end: 3, newText: 'b' }], LINE_OPS)).updatedContent, 'a\nb\n')
    assert.equal(expectOk(applyTextEdits('a\n\n\n', [{ start: 3, end: 3, newText: '' }], LINE_OPS)).updatedContent, 'a\n\n')

    // Out of range is rejected with the file's real line count.
    const oob = expectErr(applyTextEdits(src, [{ start: 2, end: 5, newText: 'x' }, { oldText: 'a', newText: 'b' }], { ...LINE_OPS, displayPath: 'f.ts' }), 'invalid_args')
    assert.deepEqual([oob.error.editIndex, oob.error.message], [0, 'invalid_edit_args: edits[0]: end 5 is beyond the end of f.ts (4 lines); use 1-4'])
  })

  it('keeps adjacent CR and LF on separate logical lines, including inserted and replaced blank lines', () => {
    const endings = ['\n', '\r', '\r\n']
    for (const a of endings) for (const b of endings) for (const c of [...endings, '']) {
      const raw = `first${a}middle${b}last${c}`
      const tail = c ? '\n' : ''
      for (const [op, expected] of [
        [{ start: 2, end: 2, newText: '\n' }, `first\n\nlast${tail}`],
        [{ after: 1, text: '\n' }, `first\n\nmiddle\nlast${tail}`],
        [{ before: 2, text: '\n' }, `first\n\nmiddle\nlast${tail}`],
        [{ start: 2, end: 2, newText: '' }, `first\nlast${tail}`],
        [{ start: 2, end: 2, newText: 'B' }, `first\nB\nlast${tail}`],
        [{ start: 2, end: 3, newText: '' }, 'first\n'],
      ] as const) {
        const result = expectOk(applyTextEdits(raw, [op], LINE_OPS))
        assert.equal(result.updatedContent.replace(/\r\n?/g, '\n'), expected)
        assert.equal(result.lfUpdated, expected)
      }
    }
  })

  it('preserves UTF-8 BOM and per-line mixed CRLF/LF/CR separators (replaced lines\' endings are reused in order; inserted lines take the neighbouring ending)', () => {
    const mixed = expectOk(applyTextEdits('\uFEFFa\r\nb\nc\rd\r\n', [{ start: 2, end: 3, newText: 'B1\nB2\nB3' }], LINE_OPS))
    assert.equal(mixed.updatedContent, '\uFEFFa\r\nB1\nB2\rB3\rd\r\n')
    const crlf = 'a\r\nb\r\nc\r\n'
    assert.equal(expectOk(applyTextEdits(crlf, [{ start: 1, end: 2, newText: 'X\n\nY' }], LINE_OPS)).updatedContent, 'X\r\n\r\nY\r\nc\r\n')
    assert.equal(expectOk(applyTextEdits(crlf, [{ start: 3, end: 3, newText: '' }], LINE_OPS)).updatedContent, 'a\r\nb\r\n')
    assert.equal(expectOk(applyTextEdits('a\rb\r', [{ before: 2, text: 'x' }], LINE_OPS)).updatedContent, 'a\rx\rb\r')
    assert.equal(expectOk(applyTextEdits('a\r\nb\n', [{ after: 2, text: 'x' }], LINE_OPS)).updatedContent, 'a\r\nb\nx\n')
    assert.equal(expectOk(applyTextEdits('a\r\nb', [{ after: 2, text: 'x\ny' }], LINE_OPS)).updatedContent, 'a\r\nb\r\nx\r\ny')
    assert.equal(expectOk(applyTextEdits('\uFEFF', [{ after: 1, text: 'x' }], LINE_OPS)).updatedContent, '\uFEFF\nx')
    const noop = expectOk(applyTextEdits('\uFEFFa\r\n', [{ start: 1, end: 1, newText: 'a\n' }], LINE_OPS))
    assert.equal(noop.changed, false); assert.equal(noop.updatedContent, '\uFEFFa\r\n')
  })
})

describe('text-edit: {before, text} / {after, text} directed insertion', () => {
  it('inserts whole-line blocks before / after a line, including EOF with and without a final newline, multi-line text and empty files', () => {
    const src = 'l1\nl2\nl3\n'
    const before = expectOk(applyTextEdits(src, [{ before: 2, text: 'x' }], LINE_OPS))
    assert.equal(before.updatedContent, 'l1\nx\nl2\nl3\n')
    assert.deepEqual(before.appliedSpans, [{ matchOffset: 3, replacedLength: 0, insertedLength: 2 }])
    assert.equal(before.changed, true)
    assert.equal(expectOk(applyTextEdits(src, [{ after: 2, text: 'x\ny\n' }], LINE_OPS)).updatedContent, 'l1\nl2\nx\ny\nl3\n')
    assert.equal(expectOk(applyTextEdits(src, [{ before: 1, text: 'hdr\n' }], LINE_OPS)).updatedContent, 'hdr\nl1\nl2\nl3\n')
    assert.equal(expectOk(applyTextEdits(src, [{ after: 3, text: 'tail' }], LINE_OPS)).updatedContent, 'l1\nl2\nl3\ntail\n')
    assert.equal(expectOk(applyTextEdits(src, [{ after: 3, text: '\n' }], LINE_OPS)).updatedContent, 'l1\nl2\nl3\n\n')

    // EOF without a final newline: the last line is closed before the block; the block itself follows its own text.
    const noEol = 'l1\nl2\nl3'
    const eofA = expectOk(applyTextEdits(noEol, [{ after: 3, text: 'l4' }], LINE_OPS))
    assert.equal(eofA.updatedContent, 'l1\nl2\nl3\nl4')
    assert.deepEqual(eofA.appliedSpans, [{ matchOffset: 8, replacedLength: 0, insertedLength: 3 }])
    assert.equal(expectOk(applyTextEdits(noEol, [{ after: 3, text: 'l4\n' }], LINE_OPS)).updatedContent, 'l1\nl2\nl3\nl4\n')
    assert.equal(expectOk(applyTextEdits(noEol, [{ after: 2, text: 'x' }], LINE_OPS)).updatedContent, 'l1\nl2\nx\nl3')

    // Empty file = one empty line: `before` keeps that line after the block, `after` closes it first.
    assert.equal(expectOk(applyTextEdits('', [{ before: 1, text: 'x' }], LINE_OPS)).updatedContent, 'x\n')
    assert.equal(expectOk(applyTextEdits('', [{ after: 1, text: 'x' }], LINE_OPS)).updatedContent, '\nx')
    assert.equal(expectOk(applyTextEdits('\n', [{ after: 1, text: 'x' }], LINE_OPS)).updatedContent, '\nx\n')
    assert.equal(expectOk(applyTextEdits('a\n\n\n', [{ after: 2, text: 'b' }], LINE_OPS)).updatedContent, 'a\n\nb\n\n')

    const oob = expectErr(applyTextEdits(src, [{ after: 4, text: 'x' }], { ...LINE_OPS, displayPath: 'f.ts' }), 'invalid_args')
    assert.equal(oob.error.message, 'invalid_edit_args: edit: after 4 is beyond the end of f.ts (3 lines); use 1-3')
    assert.ok(expectErr(applyTextEdits(src, [{ before: 4, text: 'x' }], { ...LINE_OPS, displayPath: 'f.ts' }), 'invalid_args').error.message.includes('before 4 is beyond'))
  })
})

describe('text-edit: {start, end, oldText, newText} exact match inside a line range', () => {
  const opts = { ...LINE_OPS, displayPath: 'f.ts' }
  const src = 'function a() {\n  return x\n}\nfunction b() {\n  return x\n}\n'

  it('restricts exact matching (and replaceAll / embedded guard) to the range, so duplicates elsewhere do not make it ambiguous', () => {
    expectErr(applyTextEdits(src, [{ oldText: '  return x', newText: '  return y' }]), 'ambiguous')
    const ranged = expectOk(applyTextEdits(src, [{ start: 4, end: 6, oldText: '  return x', newText: '  return y' }], opts))
    assert.equal(ranged.updatedContent, 'function a() {\n  return x\n}\nfunction b() {\n  return y\n}\n')
    assert.equal(ranged.totalReplacements, 1)
    assert.deepEqual(ranged.appliedSpans, [{ matchOffset: 43, replacedLength: 10, insertedLength: 10 }])
    assert.equal(expectOk(applyTextEdits(src, [{ start: 1, end: 3, oldText: 'function a() {\n  return x\n}', newText: 'a()' }], opts)).updatedContent, 'a()\nfunction b() {\n  return x\n}\n')
    // Multi-line match must lie fully inside the range; still exact-only (trailing whitespace is rejected with retryable text).
    assert.equal(expectOk(applyTextEdits(src, [{ start: 1, end: 2, oldText: 'function a() {\n  return x', newText: 'A' }], opts)).updatedContent, 'A\n}\nfunction b() {\n  return x\n}\n')
    const ws = expectErr(applyTextEdits('a  \nb\n', [{ start: 1, end: 2, oldText: 'a\nb', newText: 'X' }], opts), 'not_found')
    assert.equal(ws.error.closestMatch?.normalizedMatch, true)
    assert.equal(ws.error.closestMatch?.fileText, 'a  \nb')
    assert.ok(ws.error.message.includes('(lines 1-2)'))

    const ra = expectOk(applyTextEdits('user\nconst user = 1\nuser\n', [{ start: 2, end: 2, oldText: 'user', newText: 'account', replaceAll: true }], opts))
    assert.equal(ra.updatedContent, 'user\nconst account = 1\nuser\n')
    assert.equal(ra.totalReplacements, 1)
    const emb = expectErr(applyTextEdits('const userName = 1\nconst userName = 2\n', [{ start: 1, end: 1, oldText: 'user', newText: 'person', replaceAll: true }], opts), 'embedded_match')
    assert.deepEqual([emb.error.line, emb.error.surroundingToken], [1, 'userName'])
    assert.equal(expectOk(applyTextEdits('const userName = 1\nconst userName = 2\n', [{ start: 1, end: 1, oldText: 'user', newText: 'person', replaceAll: true, allowEmbeddedMatch: true }], opts)).updatedContent, 'const personName = 1\nconst userName = 2\n')
  })

  it('diagnoses not-found inside a range with global line numbers: crossing the boundary, occurring outside, ambiguous inside, nothing similar', () => {
    const straddle = expectErr(applyTextEdits(src, [{ start: 1, end: 2, oldText: '  return x\n}', newText: 'X' }], opts), 'not_found')
    assert.deepEqual([straddle.error.editIndex, straddle.error.matchLines], [0, [2]])
    assert.ok(straddle.error.message.includes('oldText is not fully inside lines 1-2 of f.ts: it matches at line 2 but crosses the range boundary'), straddle.error.message)
    const tail = expectErr(applyTextEdits(src, [{ start: 5, end: 6, oldText: 'function b() {\n  return x', newText: 'X' }], opts), 'not_found')
    assert.equal(tail.error.matchLines?.[0], 4)
    const outside = expectErr(applyTextEdits(src, [{ start: 1, end: 1, oldText: '  return x', newText: 'X' }], opts), 'not_found')
    assert.deepEqual(outside.error.matchLines, [2, 5])
    assert.ok(outside.error.message.includes('was not found inside lines 1-1 of f.ts (edit rejected). It occurs at line 2, 5 outside the range'), outside.error.message)
    const ambIn = expectErr(applyTextEdits('a\nx\nx\n', [{ start: 1, end: 3, oldText: 'x', newText: 'y' }], opts), 'ambiguous')
    assert.deepEqual([ambIn.error.matchCount, ambIn.error.matchLines], [2, [2, 3]])
    assert.ok(ambIn.error.message.includes('appeared 2 times in f.ts (lines 1-3)'))
    const nf = expectErr(applyTextEdits(src, [{ start: 1, end: 3, oldText: 'nope', newText: 'X' }], opts), 'not_found')
    assert.ok(nf.error.message.includes('oldText was not found in f.ts (lines 1-3) (edit rejected). No similar text found'), nf.error.message)
    const oob = expectErr(applyTextEdits(src, [{ start: 0, end: 99, oldText: 'x', newText: 'y' }], opts), 'invalid_args')
    assert.ok(oob.error.message.includes('start must be a positive safe integer'))
  })
})

describe('text-edit: line and text operations planned against one snapshot', () => {
  const opts = { ...LINE_OPS, displayPath: 'f.ts' }
  const src = 'a\nb\nc\nd\n'

  it('applies every operation once with unified offsets; zero-width insertions at a replaced region boundary are fine', () => {
    const batch = expectOk(applyTextEdits(src, [
      { after: 4, text: 'e' },
      { start: 2, end: 2, newText: 'B\nB2' },
      { before: 2, text: 'hdr' },
      { oldText: 'd', newText: 'D' },
    ], opts))
    assert.equal(batch.updatedContent, 'a\nhdr\nB\nB2\nc\nD\ne\n')
    assert.equal(batch.lfUpdated, 'a\nhdr\nB\nB2\nc\nD\ne\n')
    assert.deepEqual(batch.appliedSpans, [
      { matchOffset: 2, replacedLength: 0, insertedLength: 4 },
      { matchOffset: 2, replacedLength: 2, insertedLength: 5 },
      { matchOffset: 6, replacedLength: 1, insertedLength: 1 },
      { matchOffset: 8, replacedLength: 0, insertedLength: 2 },
    ])
    assert.equal(batch.totalReplacements, 4)
    const adj = expectOk(applyTextEdits(src, [{ start: 2, end: 2, newText: 'B' }, { start: 3, end: 3, newText: 'C' }, { after: 2, text: 'mid' }, { oldText: 'a', newText: 'A' }], opts))
    assert.equal(adj.updatedContent, 'A\nB\nmid\nC\nd\n')
    // Line-based diagnostics keep global line numbers when planned alongside other operations.
    const dup = expectErr(applyTextEdits(src, [{ before: 1, text: 'h' }, { oldText: 'a', newText: 'z' }, { start: 2, end: 2, oldText: 'd', newText: 'D' }], opts), 'not_found')
    assert.deepEqual([dup.error.editIndex, dup.error.matchLines], [2, [4]])
    assert.ok(dup.error.message.includes('edits[2].oldText was not found inside lines 2-2 of f.ts (edit rejected). It occurs at line 4 outside the range'))
    const rev = expectOk(extractEditOperations({ path: 'f.ts', revision: REV, edits: [{ before: 2, text: 'x' }, { oldText: 'c', newText: 'C' }] }))
    assert.equal(expectOk(applyTextEdits(src, rev.operations, LINE_OPS)).updatedContent, 'a\nx\nb\nC\nd\n')
  })

  it('rejects real overlaps, shared line ranges and insertions at the same point; nothing is applied', () => {
    const ov1 = expectErr(applyTextEdits(src, [{ start: 2, end: 3, newText: 'X' }, { oldText: 'c', newText: 'C' }], opts), 'overlap')
    assert.deepEqual([ov1.error.editIndex, ov1.error.conflictingEditIndex], [0, 1])
    assert.ok(ov1.error.message.includes('edits[0] and edits[1] overlap in f.ts'))
    const ov2 = expectErr(applyTextEdits(src, [{ start: 1, end: 3, newText: 'X' }, { start: 3, end: 4, newText: 'Y' }], opts), 'overlap')
    assert.equal(ov2.error.conflictingEditIndex, 1)
    // An insertion strictly inside a multi-line replaced range conflicts; one at the range's start boundary does not (see `adj` above).
    const ov3 = expectErr(applyTextEdits(src, [{ start: 2, end: 3, oldText: 'b\nc', newText: 'X' }, { before: 3, text: 'i' }], opts), 'overlap')
    assert.deepEqual([ov3.error.editIndex, ov3.error.conflictingEditIndex], [0, 1])
    const same = expectErr(applyTextEdits(src, [{ before: 3, text: 'x' }, { after: 2, text: 'y' }], opts), 'overlap')
    assert.ok(same.error.message.includes('edits[0] and edits[1] insert at the same position in f.ts (merge into a single edit)'))
  })
})
