/**
 * `@helmx/ui` `<DiffView>` & `diff-view-model` contract tests:
 * `UI_SHARED_EXPORTS` registration, deterministic hunk slicing, CJK/ASCII word-diff, and SSR modes.
 */
import assert from 'node:assert/strict'
import { createElement as e } from 'react'
import { renderToString } from 'react-dom/server'
import { describe, test } from 'vitest'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import { DiffView, UiLocaleProvider, buildTextDiffHunks, computeWordDiffSegments, decorateDiffHunks } from '../src/index.js'

describe('DiffView & diff-view-model', () => {
  test('registers DiffView and diff helpers in UI_SHARED_EXPORTS', () => {
    const shared = UI_SHARED_EXPORTS as readonly string[]
    for (const sym of ['DiffView', 'buildTextDiffHunks', 'computeWordDiffSegments', 'decorateDiffHunks']) {
      assert.ok(shared.includes(sym), `missing ${sym}`)
    }
  })

  test('buildTextDiffHunks slices long texts into compact context hunks with accurate line numbers', () => {
    assert.deepEqual(buildTextDiffHunks('same\nlines', 'same\nlines'), { hunks: [], additions: 0, deletions: 0, changed: false })
    const added = buildTextDiffHunks('', 'first\nsecond')
    assert.deepEqual([added.changed, added.additions, added.deletions, added.hunks.length, added.hunks[0]!.header], [true, 2, 0, 1, '@@ -0,0 +1,2 @@'])
    const removed = buildTextDiffHunks('first\nsecond', '')
    assert.deepEqual([removed.changed, removed.additions, removed.deletions, removed.hunks[0]!.header], [true, 0, 2, '@@ -1,2 +0,0 @@'])

    const before = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
    const after = [...before]
    after[1] = 'line 2 updated'; after[27] = 'line 28 updated'
    const res = buildTextDiffHunks(before.join('\n'), after.join('\n'), { contextLines: 2 })
    assert.deepEqual([res.changed, res.additions, res.deletions, res.hunks.length], [true, 2, 2, 2])
    assert.deepEqual(res.hunks.map((h) => [h.oldStart, h.newStart]), [[1, 1], [26, 26]])
  })

  test('computeWordDiffSegments reconstructs ASCII and CJK lines verbatim and respects char budget', () => {
    const zhOld = '这是第一版笔记内容，包含旧描述。', zhNew = '这是第二版笔记内容，包含新描述。'
    const zh = computeWordDiffSegments(zhOld, zhNew)!
    assert.ok(zh !== undefined)
    assert.equal(zh.oldSegments.map((s) => s.text).join(''), zhOld)
    assert.equal(zh.newSegments.map((s) => s.text).join(''), zhNew)
    assert.ok(zh.oldSegments.some((s) => s.changed && s.text.includes('一')))
    assert.ok(zh.newSegments.some((s) => s.changed && s.text.includes('二')))

    const decorated = decorateDiffHunks(buildTextDiffHunks(zhOld, zhNew).hunks)
    assert.ok(decorated[0]!.rows[0]!.word !== undefined && decorated[0]!.rows[1]!.word !== undefined)
    assert.equal(computeWordDiffSegments('x'.repeat(2_500), 'y'.repeat(2_500)), undefined)
  })

  test('DiffView SSR renders line numbers, word highlights, wrap/plain modes, and fold bar', () => {
    const diff = buildTextDiffHunks('Alpha old line\nKeep line', 'Alpha new line\nKeep line')
    const html = renderToString(e(UiLocaleProvider, { locale: 'zh-CN' }, e(DiffView, { hunks: diff.hunks, wrapLines: true, ariaLabel: '差异预览' })))
    for (const s of ['helmx-diff-surface selectable is-wrap', 'role="region"', 'aria-label="差异预览"', 'helmx-diff-hunk', 'helmx-diff-num-old', 'helmx-diff-num-single', 'helmx-diff-word-remove', 'helmx-diff-word-add']) {
      assert.ok(html.includes(s), `missing ${s}`)
    }
    const plain = renderToString(e(DiffView, { hunks: diff.hunks, showLineNumbers: false, showHunkHeaders: false, foldThresholdRows: 2 }))
    assert.ok(plain.includes('helmx-diff-row is-plain') && plain.includes('helmx-diff-fold-bar') && !plain.includes('helmx-diff-hunk') && !plain.includes('helmx-diff-num-old'))
  })
})
