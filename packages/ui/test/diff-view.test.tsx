/**
 * `@helmx/ui` `<DiffView>` & `diff-view-model` contract tests:
 * `UI_SHARED_EXPORTS` registration, deterministic hunk slicing, CJK/ASCII
 * word-diff reconstruction, and SSR rendering of line numbers, wrap, plain mode,
 * and folding.
 */
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { describe, test } from 'vitest'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import {
  DiffView,
  UiLocaleProvider,
  buildTextDiffHunks,
  computeWordDiffSegments,
  decorateDiffHunks,
} from '../src/index.js'

describe('DiffView & diff-view-model', () => {
  test('registers DiffView and diff helpers in UI_SHARED_EXPORTS', () => {
    const shared = UI_SHARED_EXPORTS as readonly string[]
    for (const sym of ['DiffView', 'buildTextDiffHunks', 'computeWordDiffSegments', 'decorateDiffHunks']) {
      assert.ok(shared.includes(sym), `UI_SHARED_EXPORTS must include ${sym}`)
    }
  })

  test('buildTextDiffHunks slices long texts into compact context hunks with accurate line numbers', () => {
    assert.deepEqual(buildTextDiffHunks('same\nlines', 'same\nlines'), {
      hunks: [],
      additions: 0,
      deletions: 0,
      changed: false,
    })

    const addedOnly = buildTextDiffHunks('', 'first\nsecond')
    assert.equal(addedOnly.changed, true)
    assert.equal(addedOnly.additions, 2)
    assert.equal(addedOnly.deletions, 0)
    assert.equal(addedOnly.hunks.length, 1)
    assert.equal(addedOnly.hunks[0]!.header, '@@ -0,0 +1,2 @@')

    const removedOnly = buildTextDiffHunks('first\nsecond', '')
    assert.equal(removedOnly.changed, true)
    assert.equal(removedOnly.additions, 0)
    assert.equal(removedOnly.deletions, 2)
    assert.equal(removedOnly.hunks[0]!.header, '@@ -1,2 +0,0 @@')

    const beforeLines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
    const afterLines = [...beforeLines]
    afterLines[1] = 'line 2 updated'
    afterLines[27] = 'line 28 updated'
    const res = buildTextDiffHunks(beforeLines.join('\n'), afterLines.join('\n'), { contextLines: 2 })
    assert.equal(res.changed, true)
    assert.equal(res.additions, 2)
    assert.equal(res.deletions, 2)
    assert.equal(res.hunks.length, 2)
    assert.equal(res.hunks[0]!.oldStart, 1)
    assert.equal(res.hunks[0]!.newStart, 1)
    assert.equal(res.hunks[1]!.oldStart, 26)
    assert.equal(res.hunks[1]!.newStart, 26)
  })

  test('computeWordDiffSegments reconstructs ASCII and CJK lines verbatim and respects char budget', () => {
    const zhOld = '这是第一版笔记内容，包含旧描述。'
    const zhNew = '这是第二版笔记内容，包含新描述。'
    const zhRes = computeWordDiffSegments(zhOld, zhNew)
    assert.ok(zhRes !== undefined)
    assert.equal(zhRes.oldSegments.map((s) => s.text).join(''), zhOld)
    assert.equal(zhRes.newSegments.map((s) => s.text).join(''), zhNew)
    assert.ok(zhRes.oldSegments.some((s) => s.changed && s.text.includes('一')))
    assert.ok(zhRes.newSegments.some((s) => s.changed && s.text.includes('二')))

    const decorated = decorateDiffHunks(buildTextDiffHunks(zhOld, zhNew).hunks)
    assert.ok(decorated[0]!.rows[0]!.word !== undefined)
    assert.ok(decorated[0]!.rows[1]!.word !== undefined)

    assert.equal(computeWordDiffSegments('x'.repeat(2_500), 'y'.repeat(2_500)), undefined)
  })

  test('DiffView SSR renders line numbers, word highlights, wrap/plain modes, and fold bar', () => {
    const diff = buildTextDiffHunks('Alpha old line\nKeep line', 'Alpha new line\nKeep line')
    const html = renderToString(
      createElement(
        UiLocaleProvider,
        { locale: 'zh-CN' },
        createElement(DiffView, {
          hunks: diff.hunks,
          wrapLines: true,
          ariaLabel: '差异预览',
        }),
      ),
    )
    assert.ok(html.includes('helmx-diff-surface selectable is-wrap'))
    assert.ok(html.includes('role="region"'))
    assert.ok(html.includes('aria-label="差异预览"'))
    assert.ok(html.includes('helmx-diff-hunk'))
    assert.ok(html.includes('helmx-diff-num-old'))
    assert.ok(html.includes('helmx-diff-num-single'))
    assert.ok(html.includes('helmx-diff-word-remove'))
    assert.ok(html.includes('helmx-diff-word-add'))

    const plainHtml = renderToString(
      createElement(DiffView, {
        hunks: diff.hunks,
        showLineNumbers: false,
        showHunkHeaders: false,
        foldThresholdRows: 2,
      }),
    )
    assert.ok(plainHtml.includes('helmx-diff-row is-plain'))
    assert.ok(!plainHtml.includes('helmx-diff-hunk'))
    assert.ok(!plainHtml.includes('helmx-diff-num-old'))
    assert.ok(plainHtml.includes('helmx-diff-fold-bar'))
  })
})
