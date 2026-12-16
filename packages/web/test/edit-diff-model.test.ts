/**
 * edit 差异展示纯函数测试：checkEditToolResult / buildPendingEditDiff / decorateAppliedDiffRows。
 */
import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { wordsWithSpaceDiff, type ChangeObject, type DiffWordsOptionsAbortable } from 'diff'
import type { ToolDiffRow } from '@helmx/protocol'
import {
  buildPendingEditDiff,
  checkEditToolResult,
  decorateAppliedDiffRows,
  PENDING_DIFF_MAX_EDIT_LENGTH,
  PENDING_DIFF_MAX_INPUT_CHARS,
  PENDING_DIFF_MAX_ROWS,
  WORD_DIFF_MAX_EDIT_LENGTH,
  WORD_DIFF_MAX_LINE_CHARS,
} from '../src/conversation/edit-diff-model.js'
import { firstChangedDiffLine } from '../src/conversation/tool-body-model.js'

const validEditResult = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  path: '/abs/x.ts',
  nodeId: 'local',
  replaced: true,
  diff: {
    rows: [
      { kind: 'context', oldLine: 9, newLine: 9, text: 'const a = 1' },
      { kind: 'remove', oldLine: 10, text: 'const b = 2' },
      { kind: 'add', newLine: 10, text: 'const b = 3' },
    ],
    addedLines: 1,
    removedLines: 1,
    firstChangedLine: 10,
    truncated: false,
  },
  ...overrides,
})

const withDiff = (patch: Record<string, unknown>) => {
  const base = validEditResult()
  return { ...base, diff: { ...(base.diff as Record<string, unknown>), ...patch } }
}

const wordText = (row: { text: string; word?: ReadonlyArray<{ text: string }> }) =>
  row.word?.map((s) => s.text).join('') ?? row.text

test('checkEditToolResult：Schema 校验、非法行号/多余字段/预算拒绝与 lineNumbersKnown:false', () => {
  const ok = checkEditToolResult(validEditResult())
  assert.ok(ok.ok && ok.value.path === '/abs/x.ts' && ok.value.diff.addedLines === 1 && ok.value.diff.rows.length === 3)
  assert.equal(firstChangedDiffLine(ok.value.diff), 10)
  const noop = checkEditToolResult(validEditResult({ replaced: false, diff: { rows: [], addedLines: 0, removedLines: 0, truncated: false } }))
  assert.ok(noop.ok && noop.value.replaced === false && noop.value.diff.rows.length === 0)

  const invalidCases: Array<[unknown, RegExp?]> = [
    [undefined],
    ['edit_ok'],
    [null],
    [{ path: '/a', nodeId: 'local', replaced: true }, /diff/],
    [validEditResult({ replaced: 'no' }), /replaced/],
    [withDiff({ rows: [{ kind: 'remove', oldLine: 0, text: 'x' }] }), /rows(?:\[0\]|\/0)/],
    [withDiff({ rows: [{ kind: 'context', oldLine: 3, text: '缺 newLine' }] })],
    [withDiff({ rows: [{ kind: 'add', newLine: 2.5, text: 'x' }] })],
    [validEditResult({ extra: 'nope' }), /additional properties/],
    [withDiff({ note: 'x' }), /additional properties/],
    [withDiff({ rows: Array.from({ length: 10 }, (_, i) => ({ kind: 'add', newLine: i + 1, text: 'x'.repeat(4096) })), addedLines: 10, removedLines: 0, firstChangedLine: 1 }), /budget/],
  ]
  for (const [input, pattern] of invalidCases) {
    const res = checkEditToolResult(input)
    assert.equal(res.ok, false)
    if (!res.ok && pattern) assert.match(res.reason, pattern)
  }

  const snippet = checkEditToolResult({
    path: '/repo/src/snippet.ts', nodeId: 'local', replaced: true,
    diff: { rows: [{ kind: 'remove', oldLine: 1, text: 'oldLine' }, { kind: 'add', newLine: 1, text: 'newLine' }], addedLines: 1, removedLines: 1, truncated: false, lineNumbersKnown: false },
  })
  assert.ok(snippet.ok && snippet.value.diff.lineNumbersKnown === false && snippet.value.diff.firstChangedLine === undefined)
  assert.equal(firstChangedDiffLine(snippet.value.diff), undefined)
})

test('buildPendingEditDiff：单行替换、纯增/纯删、缺失入参、edits[] 批量、换行保留与词级边界', () => {
  const pending = buildPendingEditDiff({ path: '/a.ts', oldText: 'const a = 1\nconst b = 2\nconst c = 3', newText: 'const a = 1\nconst b = 9\nconst c = 3' })
  assert.ok(pending?.kind === 'computed')
  assert.deepEqual([pending.addedLines, pending.removedLines, pending.truncated], [1, 1, false])
  assert.match(pending.rows.map((r) => r.kind).join(','), /context.*remove.*add/)
  for (const row of pending.rows) assert.equal('oldLine' in row || 'newLine' in row, false)
  const [rem, add] = [pending.rows.find((r) => r.kind === 'remove')!, pending.rows.find((r) => r.kind === 'add')!]
  assert.ok(rem.text === 'const b = 2' && add.text === 'const b = 9')
  assert.ok(rem.word?.some((s) => s.changed && s.text.includes('2')) && add.word?.some((s) => s.changed && s.text.includes('9')))
  assert.equal(wordText(rem), rem.text)
  assert.equal(wordText(add), add.text)

  const addOnly = buildPendingEditDiff({ oldText: 'a\n', newText: 'a\nb\nc\n' })
  const remOnly = buildPendingEditDiff({ oldText: 'a\nb\nc\n', newText: 'a\n' })
  assert.ok(addOnly?.kind === 'computed' && addOnly.addedLines === 2 && addOnly.removedLines === 0)
  assert.ok(remOnly?.kind === 'computed' && remOnly.addedLines === 0 && remOnly.removedLines === 2)

  for (const miss of [undefined, { path: '/a' }, { oldText: 'x' }]) assert.equal(buildPendingEditDiff(miss), undefined)

  for (const [oldText, newText] of [['a', 'a\n'], ['a\n', 'a']]) {
    const r = buildPendingEditDiff({ oldText, newText })
    assert.ok(r?.kind === 'computed' && r.addedLines === 1 && r.removedLines === 1)
  }

  for (const pair of [
    { oldText: 'a\nb\nc\nd', newText: 'a\nx\ny\nd' },
    { oldText: `${'x'.repeat(2049)}-old`, newText: `${'x'.repeat(2049)}-new` },
  ]) {
    const r = buildPendingEditDiff(pair)
    assert.ok(r?.kind === 'computed')
    for (const row of r.rows) if (row.kind !== 'context') assert.equal(row.word, undefined)
  }

  const batch = buildPendingEditDiff({
    path: '/a.ts',
    edits: [{ oldText: 'alpha = 1', newText: 'alpha = 2' }, { oldText: 'beta = 10\nbeta2 = 20', newText: 'beta = 99\nbeta2 = 20' }],
  })
  assert.ok(batch?.kind === 'computed' && batch.addedLines === 2 && batch.removedLines === 2)
  assert.ok(batch.rows.some((r) => r.kind === 'remove' && r.text === 'alpha = 1') && batch.rows.some((r) => r.kind === 'add' && r.text === 'beta = 99'))

  const strBatch = buildPendingEditDiff({ path: '/a.ts', edits: JSON.stringify([{ oldText: 'oldLine', newText: 'newLine' }]) })
  assert.ok(strBatch?.kind === 'computed' && strBatch.addedLines === 1 && strBatch.removedLines === 1)
})

test('buildPendingEditDiff：超字符预算 / 超编辑距离 skipped 与超行数上限截断', (t) => {
  const charSkip = buildPendingEditDiff({ oldText: 'x'.repeat(PENDING_DIFF_MAX_INPUT_CHARS + 1), newText: 'y' })
  assert.ok(charSkip?.kind === 'skipped' && /budget/.test(charSkip.reason))

  const overEdit = PENDING_DIFF_MAX_EDIT_LENGTH + 500
  const editSkip = buildPendingEditDiff({
    oldText: Array.from({ length: overEdit }, (_, i) => `old-${i}`).join('\n'),
    newText: Array.from({ length: overEdit }, (_, i) => `new-${i}`).join('\n'),
  })
  assert.ok(editSkip?.kind === 'skipped' && /budget/.test(editSkip.reason))

  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-06-01T12:00:00.000Z') })
  t.onTestFinished(() => { vi.useRealTimers() })
  const half = PENDING_DIFF_MAX_ROWS / 2 + 50
  const trunc = buildPendingEditDiff({
    oldText: Array.from({ length: half }, (_, i) => `old-${i}`).join('\n'),
    newText: Array.from({ length: half }, (_, i) => `new-${i}`).join('\n'),
  })
  assert.ok(trunc?.kind === 'computed' && trunc.truncated && trunc.rows.length === PENDING_DIFF_MAX_ROWS && trunc.addedLines === half && trunc.removedLines === half)
})

test('decorateAppliedDiffRows：只读不可变、隔行不标注、空白/空行/Unicode 保真与字符/编辑距离上限', (t) => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-06-01T12:00:00.000Z') })
  t.onTestFinished(() => { vi.useRealTimers() })

  const rows: ToolDiffRow[] = [
    { kind: 'context', oldLine: 1, newLine: 1, text: 'l1' },
    { kind: 'remove', oldLine: 2, text: 'value = 1' },
    { kind: 'add', newLine: 2, text: 'value = 2' },
    { kind: 'context', oldLine: 3, newLine: 3, text: 'l3' },
  ]
  const view = decorateAppliedDiffRows(rows)
  assert.ok(view[1]!.word?.some((s) => s.changed) && view[2]!.word?.some((s) => s.changed))
  assert.equal('word' in rows[1]!, false)
  assert.equal(view.length, rows.length)

  const separated = decorateAppliedDiffRows([{ kind: 'remove', oldLine: 2, text: 'a' }, { kind: 'context', oldLine: 3, newLine: 2, text: 'mid' }, { kind: 'add', newLine: 3, text: 'b' }])
  for (const r of separated) assert.equal(r.word, undefined)

  // Leading indent expansion & independent segment objects
  const indent = decorateAppliedDiffRows([{ kind: 'remove', oldLine: 1, text: '  const x = 1' }, { kind: 'add', newLine: 1, text: '    const x = 1' }])
  assert.deepEqual(indent[0]!.word, [{ text: '  ', changed: false }, { text: 'const x = 1', changed: false }])
  assert.deepEqual(indent[1]!.word, [{ text: '  ', changed: false }, { text: '  ', changed: true }, { text: 'const x = 1', changed: false }])
  assert.ok(indent[0]!.word![0] !== indent[1]!.word![0])

  // Empty-line pairing
  const eOld = decorateAppliedDiffRows([{ kind: 'remove', oldLine: 1, text: '' }, { kind: 'add', newLine: 1, text: 'hello world' }])
  assert.equal('word' in eOld[0]!, false)
  assert.deepEqual(eOld[1]!.word, [{ text: 'hello world', changed: true }])
  const eNew = decorateAppliedDiffRows([{ kind: 'remove', oldLine: 1, text: 'hello world' }, { kind: 'add', newLine: 1, text: '' }])
  assert.deepEqual(eNew[0]!.word, [{ text: 'hello world', changed: true }])
  assert.equal('word' in eNew[1]!, false)
  const eBoth = decorateAppliedDiffRows([{ kind: 'remove', oldLine: 1, text: '' }, { kind: 'add', newLine: 1, text: '' }])
  assert.equal('word' in eBoth[0]! || 'word' in eBoth[1]!, false)

  // Whitespace, Chinese, and rich Unicode pairs
  for (const [before, after] of [
    ['  const value = 1', '  const value = 42'], ['\treturn oldName  ', '\treturn newName '], ['a + b', 'a  +  b'],
    ['中文 说明', '中文 改动说明'], ['prefix suffix', 'prefix inserted suffix'], ['\t  foo(a)', '\t  bar(a)'],
    ['\tfoo', '  foo'], ['   ', '     '], ['\u00A0foo', '\u00A0bar'], ['\u3000中文', '\u3000改文'],
    ['こんにちは world', 'こんばんは world'], ['const café = "naïve"', 'const cafe = "naive"'],
    ['status 😀 ok', 'status 😎 ok'], ['a 👨‍👩‍👧‍👦 b', 'a 👩‍💻 b'], ['e\u0301 foo', 'e\u0301 bar'],
  ] as const) {
    const res = decorateAppliedDiffRows([{ kind: 'remove', oldLine: 1, text: before }, { kind: 'add', newLine: 1, text: after }])
    assert.ok(res[0]!.word !== undefined && res[1]!.word !== undefined)
    assert.equal(wordText(res[0]!), before)
    assert.equal(wordText(res[1]!), after)
  }

  // Exact 2048 vs 2049 chars, sparse 200-word diff, dense >1024 edit-length skip
  const [exOld, exNew] = [`${'a'.repeat(WORD_DIFF_MAX_LINE_CHARS - 3)}old`, `${'a'.repeat(WORD_DIFF_MAX_LINE_CHARS - 3)}new`]
  const exRows = decorateAppliedDiffRows([{ kind: 'remove', oldLine: 1, text: exOld }, { kind: 'add', newLine: 1, text: exNew }])
  assert.ok(wordText(exRows[0]!) === exOld && wordText(exRows[1]!) === exNew)
  const ovRows = decorateAppliedDiffRows([{ kind: 'remove', oldLine: 1, text: `${exOld}x` }, { kind: 'add', newLine: 1, text: `${exNew}x` }])
  assert.equal('word' in ovRows[0]! || 'word' in ovRows[1]!, false)

  const longOld = Array.from({ length: 200 }, (_, i) => `w${i}`).join(' ')
  const longNew = Array.from({ length: 200 }, (_, i) => (i === 5 || i === 100 || i === 195 ? `E${i}` : `w${i}`)).join(' ')
  const longRows = decorateAppliedDiffRows([{ kind: 'remove', oldLine: 1, text: longOld }, { kind: 'add', newLine: 1, text: longNew }])
  assert.ok(wordText(longRows[0]!) === longOld && wordText(longRows[1]!) === longNew)
  assert.deepEqual([longRows[0]!.word?.filter((s) => s.changed).length, longRows[1]!.word?.filter((s) => s.changed).length], [3, 3])

  const denseOld = Array.from({ length: 600 }, (_, i) => `a${i.toString(36)}`).join(' ').slice(0, WORD_DIFF_MAX_LINE_CHARS)
  const denseNew = Array.from({ length: 600 }, (_, i) => `b${i.toString(36)}`).join(' ').slice(0, WORD_DIFF_MAX_LINE_CHARS)
  assert.ok(denseOld.length === WORD_DIFF_MAX_LINE_CHARS && WORD_DIFF_MAX_EDIT_LENGTH === 1_024)
  const denseRows = decorateAppliedDiffRows([{ kind: 'remove', oldLine: 1, text: denseOld }, { kind: 'add', newLine: 1, text: denseNew }])
  assert.equal('word' in denseRows[0]! || 'word' in denseRows[1]!, false)
})

test('词级标注单次调用 diffWordsWithSpace 同步产出双侧并保持预算/超时降级契约', (t) => {
  const expectedOpts = { maxEditLength: WORD_DIFF_MAX_EDIT_LENGTH, timeout: 30 }
  type Target = { diff(a: string, b: string, o?: DiffWordsOptionsAbortable): ChangeObject<string>[] | undefined }
  const target: Target = wordsWithSpaceDiff
  const origDiff = target.diff.bind(target)
  const spy = vi.spyOn(target, 'diff')
  const resetSpy = () => { spy.mockReset(); spy.mockImplementation((a, b, o) => origDiff(a, b, o)) }
  t.onTestFinished(() => { spy.mockRestore(); vi.useRealTimers() })
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-06-01T12:00:00.000Z') })

  const appliedIn: ToolDiffRow[] = [{ kind: 'remove', oldLine: 1, text: '  const value = oldName' }, { kind: 'add', newLine: 1, text: '  const value = newName' }]
  const expectedArgs = ['const value = oldName', 'const value = newName', expectedOpts]

  // 1. Timed out (returns undefined) -> single call, neither side has word
  for (const run of [() => decorateAppliedDiffRows(appliedIn), () => { const r = buildPendingEditDiff({ oldText: appliedIn[0]!.text, newText: appliedIn[1]!.text }); assert.ok(r?.kind === 'computed'); return r.rows }]) {
    resetSpy(); spy.mockReturnValueOnce(undefined)
    const out = run()
    assert.equal(spy.mock.calls.length, 1)
    assert.deepEqual(spy.mock.calls[0], expectedArgs)
    assert.equal('word' in out[0]! || 'word' in out[1]!, false)
  }

  // 2. Single real call produces both sides even if a second call would return undefined
  for (const run of [() => decorateAppliedDiffRows(appliedIn), () => { const r = buildPendingEditDiff({ oldText: appliedIn[0]!.text, newText: appliedIn[1]!.text }); assert.ok(r?.kind === 'computed'); return r.rows }]) {
    resetSpy(); spy.mockImplementationOnce((a, b, o) => origDiff(a, b, o)).mockReturnValueOnce(undefined)
    const out = run()
    assert.equal(spy.mock.calls.length, 1)
    assert.deepEqual(spy.mock.calls[0], expectedArgs)
    assert.ok(out[0]!.word?.some((s) => s.changed && s.text === 'oldName') && out[1]!.word?.some((s) => s.changed && s.text === 'newName'))
    assert.ok(wordText(out[0]!) === appliedIn[0]!.text && wordText(out[1]!) === appliedIn[1]!.text)
  }

  // 3. Monotonic clock exceeding 30ms timeout
  vi.useRealTimers(); resetSpy()
  let now = 10_000
  const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => { const c = now; now += 31; return c })
  t.onTestFinished(() => dateSpy.mockRestore())
  const realTimeout = decorateAppliedDiffRows(appliedIn)
  assert.equal(spy.mock.calls.length, 1)
  assert.equal('word' in realTimeout[0]! || 'word' in realTimeout[1]!, false)
})
