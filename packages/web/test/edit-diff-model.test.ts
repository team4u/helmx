/**
 * edit 差异展示纯函数测试：
 * 1. checkEditToolResult：EDIT_TOOL_RESULT_SCHEMA 驱动校验（合法 / 缺字段 /
 *    非法行号 / 多余字段 / 非 const / 类型不符）；
 * 2. buildPendingEditDiff：待执行片段差异（替换/纯增/纯删）、缺失入参、
 *    超输入预算、超编辑距离预算（大输入防 O(n*m) 卡死）、行数截断；
 * 3. 词级标注：单删单增行对、多行块不加词、超长行不加词；
 * 4. decorateAppliedDiffRows：装饰不改动内核行数据、返回新数组。
 */
import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { wordsWithSpaceDiff, type ChangeObject, type DiffWordsOptionsAbortable } from 'diff'
import {
  buildPendingEditDiff,
  checkEditToolResult,
  decorateAppliedDiffRows,
  PENDING_DIFF_MAX_INPUT_CHARS,
  PENDING_DIFF_MAX_EDIT_LENGTH,
  PENDING_DIFF_MAX_ROWS,
  WORD_DIFF_MAX_EDIT_LENGTH,
  WORD_DIFF_MAX_LINE_CHARS,
} from '../src/conversation/edit-diff-model.js'
import { firstChangedDiffLine } from '../src/conversation/tool-body-model.js'
import type { ToolDiffRow } from '@helmx/protocol'

function validEditResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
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
  }
}

// ---------------------------------------------------------------------------
// checkEditToolResult
// ---------------------------------------------------------------------------

test('checkEditToolResult：合法内核元数据通过并透传值', () => {
  const check = checkEditToolResult(validEditResult())
  assert.equal(check.ok, true)
  if (!check.ok) return
  assert.equal(check.value.path, '/abs/x.ts')
  assert.equal(check.value.diff.addedLines, 1)
  assert.equal(check.value.diff.rows.length, 3)
})

test('checkEditToolResult：undefined / 非对象 / 缺 diff / replaced 非 true 均拒绝', () => {
  assert.equal(checkEditToolResult(undefined).ok, false)
  assert.equal(checkEditToolResult('edit_ok').ok, false)
  assert.equal(checkEditToolResult(null).ok, false)
  const missingDiff = checkEditToolResult({ path: '/a', nodeId: 'local', replaced: true })
  assert.equal(missingDiff.ok, false)
  if (missingDiff.ok) return
  assert.match(missingDiff.reason, /diff/)
  const notReplaced = checkEditToolResult(validEditResult({ replaced: false }))
  assert.equal(notReplaced.ok, false)
  if (notReplaced.ok) return
  assert.match(notReplaced.reason, /replaced/)
})

test('checkEditToolResult：行号 0 / 负数 / 非整数与 rows 形状非法拒绝（不伪造行号）', () => {
  const badLine = validEditResult()
  ;(badLine.diff as { rows: unknown[] }).rows = [{ kind: 'remove', oldLine: 0, text: 'x' }]
  const checkLine = checkEditToolResult(badLine)
  assert.equal(checkLine.ok, false)
  if (checkLine.ok) return
  assert.match(checkLine.reason, /rows(?:\[0\]|\/0)/)

  const badShape = validEditResult()
  ;(badShape.diff as { rows: unknown[] }).rows = [{ kind: 'context', oldLine: 3, text: '缺 newLine' }]
  assert.equal(checkEditToolResult(badShape).ok, false)

  const floatLine = validEditResult()
  ;(floatLine.diff as { rows: unknown[] }).rows = [{ kind: 'add', newLine: 2.5, text: 'x' }]
  assert.equal(checkEditToolResult(floatLine).ok, false)
})

test('checkEditToolResult：additionalProperties:false 拒绝未声明字段', () => {
  const extra = validEditResult({ extra: 'nope' })
  const check = checkEditToolResult(extra)
  assert.equal(check.ok, false)
  if (check.ok) return
  assert.match(check.reason, /additional properties/)

  const extraInDiff = validEditResult()
  ;(extraInDiff.diff as Record<string, unknown>).note = 'x'
  const checkDiff = checkEditToolResult(extraInDiff)
  assert.equal(checkDiff.ok, false)
  if (checkDiff.ok) return
  assert.match(checkDiff.reason, /additional properties/)
})

// ---------------------------------------------------------------------------
// buildPendingEditDiff
// ---------------------------------------------------------------------------

test('buildPendingEditDiff：单行替换产生 remove+add+context，行数据无文件行号', () => {
  const pending = buildPendingEditDiff({
    path: '/a.ts',
    oldText: 'const a = 1\nconst b = 2\nconst c = 3',
    newText: 'const a = 1\nconst b = 9\nconst c = 3',
  })
  assert.ok(pending !== undefined && pending.kind === 'computed')
  if (pending.kind !== 'computed') return
  assert.equal(pending.addedLines, 1)
  assert.equal(pending.removedLines, 1)
  assert.equal(pending.truncated, false)
  const kinds = pending.rows.map((r) => r.kind).join(',')
  assert.match(kinds, /remove/)
  assert.match(kinds, /add/)
  assert.match(kinds, /context/)
  // 待执行片段绝不携带文件行号
  for (const row of pending.rows) {
    assert.equal('oldLine' in row, false)
    assert.equal('newLine' in row, false)
  }
  const remove = pending.rows.find((r) => r.kind === 'remove')
  const add = pending.rows.find((r) => r.kind === 'add')
  assert.equal(remove?.text, 'const b = 2')
  assert.equal(add?.text, 'const b = 9')
  // 单删单增行对带词级标注：变化词 '2' / '9' 加深
  assert.ok(remove?.word?.some((s) => s.changed && s.text.includes('2')), 'remove 行词级标注含变化词')
  assert.ok(add?.word?.some((s) => s.changed && s.text.includes('9')), 'add 行词级标注含变化词')
  assert.equal(remove?.word?.map((segment) => segment.text).join(''), remove?.text, '删除行高亮后仍是原文')
  assert.equal(add?.word?.map((segment) => segment.text).join(''), add?.text, '新增行高亮后仍是原文')
})

test('buildPendingEditDiff：纯新增 / 纯删除计数正确', () => {
  const addOnly = buildPendingEditDiff({ oldText: 'a\n', newText: 'a\nb\nc\n' })
  assert.ok(addOnly !== undefined && addOnly.kind === 'computed')
  if (addOnly.kind === 'computed') {
    assert.equal(addOnly.addedLines, 2)
    assert.equal(addOnly.removedLines, 0)
  }
  const removeOnly = buildPendingEditDiff({ oldText: 'a\nb\nc\n', newText: 'a\n' })
  assert.ok(removeOnly !== undefined && removeOnly.kind === 'computed')
  if (removeOnly.kind === 'computed') {
    assert.equal(removeOnly.addedLines, 0)
    assert.equal(removeOnly.removedLines, 2)
  }
})

test('buildPendingEditDiff：缺失 oldText/newText 返回 undefined（不编造片段）', () => {
  assert.equal(buildPendingEditDiff(undefined), undefined)
  assert.equal(buildPendingEditDiff({ path: '/a' }), undefined)
  assert.equal(buildPendingEditDiff({ oldText: 'x' }), undefined)
})

test('buildPendingEditDiff：输入超字符预算显式 skipped，不硬算', () => {
  const big = 'x'.repeat(PENDING_DIFF_MAX_INPUT_CHARS + 1)
  const pending = buildPendingEditDiff({ oldText: big, newText: 'y' })
  assert.ok(pending !== undefined && pending.kind === 'skipped')
  if (pending.kind === 'skipped') assert.match(pending.reason, /budget/)
})

test('buildPendingEditDiff：变更行数超编辑距离预算显式 skipped（大输入防卡死）', () => {
  const oldText = Array.from({ length: PENDING_DIFF_MAX_EDIT_LENGTH + 500 }, (_, i) => `old-${i}`).join('\n')
  const newText = Array.from({ length: PENDING_DIFF_MAX_EDIT_LENGTH + 500 }, (_, i) => `new-${i}`).join('\n')
  const pending = buildPendingEditDiff({ oldText, newText })
  assert.ok(pending !== undefined && pending.kind === 'skipped')
  if (pending.kind === 'skipped') assert.match(pending.reason, /budget/)
})

test('buildPendingEditDiff：行数超上限截断且统计覆盖全部变更行', (t) => {
  // 生产侧给 jsdiff 传 `timeout: 100`，它以墙钟 `Date.now()` 判定；高负载分片下一次 100ms 停顿会把
  // 「编辑距离在预算内」的输入误判为 skipped（产品防卡死属预期，但不是本用例验证的对象）。
  // 冻结 Date 后结果只由 maxEditLength 决定，断言保持确定性。
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-06-01T12:00:00.000Z') })
  t.onTestFinished(() => { vi.useRealTimers() })
  const half = PENDING_DIFF_MAX_ROWS / 2 + 50 // remove+add 行数和 > 上限，编辑距离仍在预算内
  const oldText = Array.from({ length: half }, (_, i) => `old-${i}`).join('\n')
  const newText = Array.from({ length: half }, (_, i) => `new-${i}`).join('\n')
  const pending = buildPendingEditDiff({ oldText, newText })
  assert.ok(pending !== undefined && pending.kind === 'computed')
  if (pending.kind !== 'computed') return
  assert.equal(pending.truncated, true)
  assert.equal(pending.rows.length, PENDING_DIFF_MAX_ROWS)
  assert.equal(pending.addedLines, half)
  assert.equal(pending.removedLines, half)
})

test('buildPendingEditDiff：多行替换块不做词级标注（非单删单增）', () => {
  const pending = buildPendingEditDiff({
    oldText: 'a\nb\nc\nd',
    newText: 'a\nx\ny\nd',
  })
  assert.ok(pending !== undefined && pending.kind === 'computed')
  if (pending.kind !== 'computed') return
  for (const row of pending.rows) {
    if (row.kind === 'remove' || row.kind === 'add') assert.equal(row.word, undefined)
  }
})

test('buildPendingEditDiff：超长行不做词级标注（防词级 O(n*m)）', () => {
  const long = `${'x'.repeat(2049)}-old`
  const pending = buildPendingEditDiff({ oldText: long, newText: `${'x'.repeat(2049)}-new` })
  assert.ok(pending !== undefined && pending.kind === 'computed')
  if (pending.kind !== 'computed') return
  for (const row of pending.rows) {
    if (row.kind === 'remove' || row.kind === 'add') assert.equal(row.word, undefined)
  }
})

// ---------------------------------------------------------------------------
// decorateAppliedDiffRows
// ---------------------------------------------------------------------------

test('decorateAppliedDiffRows：单删单增行对加词级标注，不改内核行数据', () => {
  const rows: ToolDiffRow[] = [
    { kind: 'context', oldLine: 1, newLine: 1, text: 'l1' },
    { kind: 'remove', oldLine: 2, text: 'value = 1' },
    { kind: 'add', newLine: 2, text: 'value = 2' },
    { kind: 'context', oldLine: 3, newLine: 3, text: 'l3' },
  ]
  const view = decorateAppliedDiffRows(rows)
  const remove = view.find((r) => r.kind === 'remove')
  const add = view.find((r) => r.kind === 'add')
  assert.ok(remove?.word?.some((s) => s.changed), 'remove 行获得词级标注')
  assert.ok(add?.word?.some((s) => s.changed), 'add 行获得词级标注')
  // 原数组不被修改（内核数据只读）
  assert.equal('word' in rows[1]!, false)
  assert.equal(view.length, rows.length)
})

test('decorateAppliedDiffRows：隔行 remove/add（非紧邻对）不加词级标注', () => {
  const rows: ToolDiffRow[] = [
    { kind: 'remove', oldLine: 2, text: 'a' },
    { kind: 'context', oldLine: 3, newLine: 2, text: 'mid' },
    { kind: 'add', newLine: 3, text: 'b' },
  ]
  const view = decorateAppliedDiffRows(rows)
  for (const row of view) assert.equal(row.word, undefined)
})

// ---------------------------------------------------------------------------
// 回归用例（原 tool-diff-regressions.test.ts 合并）
// ---------------------------------------------------------------------------

test('词级高亮逐字保留各侧源码，包含缩进、空白与中文', () => {
  const pairs = [
    ['  const value = 1', '  const value = 42'],
    ['\treturn oldName  ', '\treturn newName '],
    ['a + b', 'a  +  b'],
    ['中文 说明', '中文 改动说明'],
    ['prefix suffix', 'prefix inserted suffix'],
  ]
  for (const [before, after] of pairs) {
    const rows = decorateAppliedDiffRows([
      { kind: 'remove', oldLine: 1, text: before! },
      { kind: 'add', newLine: 1, text: after! },
    ])
    assert.equal(rows[0]!.word?.map((part) => part.text).join('') ?? rows[0]!.text, before)
    assert.equal(rows[1]!.word?.map((part) => part.text).join('') ?? rows[1]!.text, after)
  }
})

test('片段对比保留末尾换行变更，不把真实修改归为上下文', () => {
  for (const [oldText, newText] of [['a', 'a\n'], ['a\n', 'a']]) {
    const result = buildPendingEditDiff({ oldText, newText })
    assert.ok(result?.kind === 'computed')
    assert.equal(result.addedLines, 1)
    assert.equal(result.removedLines, 1)
  }
})

test('共享 Schema 校验后仍拒绝超过总文本预算的差异', () => {
  const result = checkEditToolResult({
    path: '/a.ts', nodeId: 'local', replaced: true,
    diff: {
      rows: Array.from({ length: 10 }, (_, i) => ({ kind: 'add', newLine: i + 1, text: 'x'.repeat(4096) })),
      addedLines: 10, removedLines: 0, firstChangedLine: 1, truncated: false,
    },
  })
  assert.equal(result.ok, false)
  if (!result.ok) assert.match(result.reason, /budget/)
})

test('buildPendingEditDiff：支持 edits[] 批量与 JSON 字符串容错，独立计算词级标注', () => {
  const batch = buildPendingEditDiff({
    path: '/a.ts',
    edits: [
      { oldText: 'alpha = 1', newText: 'alpha = 2' },
      { oldText: 'beta = 10\nbeta2 = 20', newText: 'beta = 99\nbeta2 = 20' },
    ],
  })
  assert.ok(batch !== undefined && batch.kind === 'computed')
  if (batch.kind !== 'computed') return
  assert.equal(batch.addedLines, 2)
  assert.equal(batch.removedLines, 2)
  assert.ok(batch.rows.some((r) => r.kind === 'remove' && r.text === 'alpha = 1'))
  assert.ok(batch.rows.some((r) => r.kind === 'add' && r.text === 'beta = 99'))

  const stringified = buildPendingEditDiff({
    path: '/a.ts',
    edits: JSON.stringify([{ oldText: 'oldLine', newText: 'newLine' }]),
  })
  assert.ok(stringified !== undefined && stringified.kind === 'computed')
  if (stringified.kind !== 'computed') return
  assert.equal(stringified.addedLines, 1)
  assert.equal(stringified.removedLines, 1)
})

test('词级标注单次调用 diffWordsWithSpace 同步产出双侧并保持预算/超时降级契约', (t) => {
  const expectedOpts = { maxEditLength: WORD_DIFF_MAX_EDIT_LENGTH, timeout: 30 }
  type AbortableWordsDiffTarget = {
    diff(
      oldStr: string,
      newStr: string,
      options?: DiffWordsOptionsAbortable,
    ): ChangeObject<string>[] | undefined
  }
  const target: AbortableWordsDiffTarget = wordsWithSpaceDiff
  const originalDiff = target.diff.bind(target)
  const spy = vi.spyOn(target, 'diff')
  const resetSpy = (): void => {
    spy.mockReset()
    spy.mockImplementation((oldStr, newStr, options) => originalDiff(oldStr, newStr, options))
  }
  t.onTestFinished(() => {
    spy.mockRestore()
    vi.useRealTimers()
  })

  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-06-01T12:00:00.000Z') })

  const appliedInput: ToolDiffRow[] = [
    { kind: 'remove', oldLine: 1, text: '  const value = oldName' },
    { kind: 'add', newLine: 1, text: '  const value = newName' },
  ]

  // 场景 1：单次词差分返回 undefined（超时/超预算），后续透传真实实现；
  // 若存在旧版第二次调用，add 侧会误获单侧高亮。单次实现必须只调用 1 次且双侧同步无 word。
  resetSpy()
  spy.mockReturnValueOnce(undefined)
  const appliedTimedOut = decorateAppliedDiffRows(appliedInput)
  assert.equal(spy.mock.calls.length, 1)
  assert.deepEqual(spy.mock.calls[0], [
    'const value = oldName',
    'const value = newName',
    expectedOpts,
  ])
  assert.equal('word' in appliedTimedOut[0]!, false)
  assert.equal('word' in appliedTimedOut[1]!, false)

  resetSpy()
  spy.mockReturnValueOnce(undefined)
  const pendingTimedOut = buildPendingEditDiff({
    oldText: '  const value = oldName',
    newText: '  const value = newName',
  })
  assert.ok(pendingTimedOut !== undefined && pendingTimedOut.kind === 'computed')
  if (pendingTimedOut.kind !== 'computed') return
  assert.equal(spy.mock.calls.length, 1)
  assert.deepEqual(spy.mock.calls[0], [
    'const value = oldName',
    'const value = newName',
    expectedOpts,
  ])
  assert.equal('word' in pendingTimedOut.rows[0]!, false)
  assert.equal('word' in pendingTimedOut.rows[1]!, false)

  // 场景 2：第 1 次透传真实实现，第 2 次（若误触发）返回 undefined；
  // 单次实现必须仅调 1 次即同时产出双侧完整 word（且带公共缩进）。
  resetSpy()
  spy
    .mockImplementationOnce((oldStr, newStr, options) => originalDiff(oldStr, newStr, options))
    .mockReturnValueOnce(undefined)
  const appliedOk = decorateAppliedDiffRows(appliedInput)
  assert.equal(spy.mock.calls.length, 1)
  assert.deepEqual(spy.mock.calls[0], [
    'const value = oldName',
    'const value = newName',
    expectedOpts,
  ])
  assert.ok(appliedOk[0]!.word?.some((s) => s.changed && s.text === 'oldName'))
  assert.ok(appliedOk[1]!.word?.some((s) => s.changed && s.text === 'newName'))
  assert.equal(appliedOk[0]!.word?.map((s) => s.text).join(''), appliedInput[0]!.text)
  assert.equal(appliedOk[1]!.word?.map((s) => s.text).join(''), appliedInput[1]!.text)

  resetSpy()
  spy
    .mockImplementationOnce((oldStr, newStr, options) => originalDiff(oldStr, newStr, options))
    .mockReturnValueOnce(undefined)
  const pendingOk = buildPendingEditDiff({
    oldText: '  const value = oldName',
    newText: '  const value = newName',
  })
  assert.ok(pendingOk !== undefined && pendingOk.kind === 'computed')
  if (pendingOk.kind !== 'computed') return
  assert.equal(spy.mock.calls.length, 1)
  assert.deepEqual(spy.mock.calls[0], [
    'const value = oldName',
    'const value = newName',
    expectedOpts,
  ])
  assert.equal(pendingOk.rows[0]!.word?.map((s) => s.text).join(''), '  const value = oldName')
  assert.equal(pendingOk.rows[1]!.word?.map((s) => s.text).join(''), '  const value = newName')

  // 场景 3：真实 diffWordsWithSpace 命中 30ms 超时（单调时钟每次推进 >30ms，不依赖内部轮数）
  vi.useRealTimers()
  resetSpy()
  let monotonicNow = 10_000
  const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
    const current = monotonicNow
    monotonicNow += 31
    return current
  })
  t.onTestFinished(() => { dateSpy.mockRestore() })

  const realTimedOut = decorateAppliedDiffRows(appliedInput)
  assert.equal(spy.mock.calls.length, 1)
  assert.equal('word' in realTimedOut[0]!, false)
  assert.equal('word' in realTimedOut[1]!, false)
})

test('词级标注保持特殊空白、空行配对与多脚本 Unicode 原文语义', (t) => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-06-01T12:00:00.000Z') })
  t.onTestFinished(() => { vi.useRealTimers() })

  // 前导缩进扩展：仅高亮新增空白，且双侧不共享同一 segment 对象引用
  const indentRows = decorateAppliedDiffRows([
    { kind: 'remove', oldLine: 1, text: '  const x = 1' },
    { kind: 'add', newLine: 1, text: '    const x = 1' },
  ])
  assert.deepEqual(indentRows[0]!.word, [
    { text: '  ', changed: false },
    { text: 'const x = 1', changed: false },
  ])
  assert.deepEqual(indentRows[1]!.word, [
    { text: '  ', changed: false },
    { text: '  ', changed: true },
    { text: 'const x = 1', changed: false },
  ])
  assert.ok(indentRows[0]!.word![0] !== indentRows[1]!.word![0], '双侧前导空白 segment 须为独立对象')

  // 空行配对：非空侧保留整行高亮，空侧不写入 word 自有属性
  const emptyOld = decorateAppliedDiffRows([
    { kind: 'remove', oldLine: 1, text: '' },
    { kind: 'add', newLine: 1, text: 'hello world' },
  ])
  assert.equal('word' in emptyOld[0]!, false)
  assert.deepEqual(emptyOld[1]!.word, [{ text: 'hello world', changed: true }])

  const emptyNew = decorateAppliedDiffRows([
    { kind: 'remove', oldLine: 1, text: 'hello world' },
    { kind: 'add', newLine: 1, text: '' },
  ])
  assert.deepEqual(emptyNew[0]!.word, [{ text: 'hello world', changed: true }])
  assert.equal('word' in emptyNew[1]!, false)

  const bothEmpty = decorateAppliedDiffRows([
    { kind: 'remove', oldLine: 1, text: '' },
    { kind: 'add', newLine: 1, text: '' },
  ])
  assert.equal('word' in bothEmpty[0]!, false)
  assert.equal('word' in bothEmpty[1]!, false)

  // 特殊空白与多脚本 Unicode：精准重建原文
  const richPairs: ReadonlyArray<readonly [string, string]> = [
    ['\t  foo(a)', '\t  bar(a)'],
    ['\tfoo', '  foo'],
    ['   ', '     '],
    ['\u00A0foo', '\u00A0bar'],
    ['\u3000中文', '\u3000改文'],
    ['こんにちは world', 'こんばんは world'],
    ['const café = "naïve"', 'const cafe = "naive"'],
    ['status 😀 ok', 'status 😎 ok'],
    ['a 👨‍👩‍👧‍👦 b', 'a 👩‍💻 b'],
    ['e\u0301 foo', 'e\u0301 bar'],
  ]
  for (const [before, after] of richPairs) {
    const view = decorateAppliedDiffRows([
      { kind: 'remove', oldLine: 1, text: before },
      { kind: 'add', newLine: 1, text: after },
    ])
    assert.ok(view[0]!.word !== undefined && view[1]!.word !== undefined)
    assert.equal(view[0]!.word.map((s) => s.text).join(''), before)
    assert.equal(view[1]!.word.map((s) => s.text).join(''), after)
  }
})

test('词级标注严格遵守字符上限与编辑距离预算（含长行稀疏改动）', (t) => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-06-01T12:00:00.000Z') })
  t.onTestFinished(() => { vi.useRealTimers() })

  // 恰好 2048 字符：允许计算
  const exactOld = `${'a'.repeat(WORD_DIFF_MAX_LINE_CHARS - 3)}old`
  const exactNew = `${'a'.repeat(WORD_DIFF_MAX_LINE_CHARS - 3)}new`
  const exactRows = decorateAppliedDiffRows([
    { kind: 'remove', oldLine: 1, text: exactOld },
    { kind: 'add', newLine: 1, text: exactNew },
  ])
  assert.equal(exactRows[0]!.word?.map((s) => s.text).join(''), exactOld)
  assert.equal(exactRows[1]!.word?.map((s) => s.text).join(''), exactNew)

  // 2049 字符：两侧均跳过
  const overRows = decorateAppliedDiffRows([
    { kind: 'remove', oldLine: 1, text: `${exactOld}x` },
    { kind: 'add', newLine: 1, text: `${exactNew}x` },
  ])
  assert.equal('word' in overRows[0]!, false)
  assert.equal('word' in overRows[1]!, false)

  // 长行分散多处改动：仍在字符与编辑距离预算内，两侧完整高亮
  const longOld = Array.from({ length: 200 }, (_, i) => `w${i}`).join(' ')
  const longNew = Array.from({ length: 200 }, (_, i) => (i === 5 || i === 100 || i === 195 ? `E${i}` : `w${i}`)).join(' ')
  assert.ok(longOld.length <= WORD_DIFF_MAX_LINE_CHARS && longNew.length <= WORD_DIFF_MAX_LINE_CHARS)
  const longRows = decorateAppliedDiffRows([
    { kind: 'remove', oldLine: 1, text: longOld },
    { kind: 'add', newLine: 1, text: longNew },
  ])
  assert.equal(longRows[0]!.word?.map((s) => s.text).join(''), longOld)
  assert.equal(longRows[1]!.word?.map((s) => s.text).join(''), longNew)
  assert.equal(longRows[0]!.word?.filter((s) => s.changed).length, 3)
  assert.equal(longRows[1]!.word?.filter((s) => s.changed).length, 3)

  // 字符数 <= 2048 但词编辑距离 > WORD_DIFF_MAX_EDIT_LENGTH：双侧跳过
  const denseOld = Array.from({ length: 600 }, (_, i) => `a${i.toString(36)}`).join(' ').slice(0, WORD_DIFF_MAX_LINE_CHARS)
  const denseNew = Array.from({ length: 600 }, (_, i) => `b${i.toString(36)}`).join(' ').slice(0, WORD_DIFF_MAX_LINE_CHARS)
  assert.ok(denseOld.length === WORD_DIFF_MAX_LINE_CHARS && WORD_DIFF_MAX_EDIT_LENGTH === 1_024)
  const denseRows = decorateAppliedDiffRows([
    { kind: 'remove', oldLine: 1, text: denseOld },
    { kind: 'add', newLine: 1, text: denseNew },
  ])
  assert.equal('word' in denseRows[0]!, false)
  assert.equal('word' in denseRows[1]!, false)
})

test('lineNumbersKnown: false 校验通过且 firstChangedDiffLine 返回 undefined（不跳虚假行号）', () => {
  const snippetResult = {
    path: '/repo/src/snippet.ts',
    nodeId: 'local',
    replaced: true as const,
    diff: {
      rows: [
        { kind: 'remove' as const, oldLine: 1, text: 'oldLine' },
        { kind: 'add' as const, newLine: 1, text: 'newLine' },
      ],
      addedLines: 1,
      removedLines: 1,
      truncated: false,
      lineNumbersKnown: false,
    },
  }
  const checked = checkEditToolResult(snippetResult)
  assert.equal(checked.ok, true)
  if (!checked.ok) return
  assert.equal(checked.value.diff.lineNumbersKnown, false)
  assert.equal(checked.value.diff.firstChangedLine, undefined)
  assert.equal(firstChangedDiffLine(checked.value.diff), undefined)

  const anchored = checkEditToolResult(validEditResult())
  assert.equal(anchored.ok, true)
  if (anchored.ok) {
    assert.equal(firstChangedDiffLine(anchored.value.diff), 10)
  }
})
