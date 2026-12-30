import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import { highlightTextRanges, indexTextRanges, SelectionAskBar } from '../src/index.js'
import { actClick, mustQuery, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

test('normalized offsets round trip across inline marks, whitespace, excluded chrome and multiple blocks', () => {
  const root = document.createElement('div')
  root.innerHTML = '<h2>  New <strong>title</strong><button>Copy</button></h2><p>Second   line<br>文档</p>'
  const index = indexTextRanges(root, 'button')
  assert.equal(index.text, 'New title Second line 文档')
  const selected = document.createRange()
  selected.setStart(mustQuery(root, 'strong').firstChild!, 2)
  selected.setEnd(mustQuery(root, 'p').firstChild!, 11)
  const offsets = index.offsets(selected)!
  assert.equal(index.text.slice(offsets.start, offsets.end), 'tle Second li')
  const restored = index.range(offsets.start, offsets.end)!
  assert.ok(restored.startContainer === selected.startContainer && restored.endContainer === selected.endContainer)
  assert.equal(restored.startOffset, 2)
  assert.equal(restored.endOffset, 11)
  selected.selectNodeContents(mustQuery(root, 'button'))
  assert.equal(index.offsets(selected), null)
  assert.equal(index.range(-1, 6), null)
})

test('document-wide highlights clean up only the ranges owned by the closing pane and leave prose unchanged', () => {
  assert.ok(UI_SHARED_EXPORTS.includes('highlightTextRanges') && UI_SHARED_EXPORTS.includes('indexTextRanges'))
  const view = document.defaultView!
  const previousCss = Object.getOwnPropertyDescriptor(view, 'CSS')
  const previousHighlight = Object.getOwnPropertyDescriptor(view, 'Highlight')
  const registry = new Map<string, Set<Range>>()
  try {
    Object.defineProperty(view, 'CSS', { configurable: true, value: { highlights: registry } })
    Object.defineProperty(view, 'Highlight', { configurable: true, value: Set })
    const root = document.createElement('div')
    root.textContent = 'first second'
    const index = indexTextRanges(root)
    const first = index.range(0, 5)!, second = index.range(6, 12)!
    const closeFirst = highlightTextRanges([first])
    const closeSecond = highlightTextRanges([second])
    const active = highlightTextRanges([first], 'active')
    assert.equal(registry.size, 2)
    closeFirst()
    active()
    assert.equal(registry.size, 1)
    assert.ok([...registry.values()][0]!.has(second))
    closeSecond()
    assert.equal(registry.size, 0)
    assert.equal(root.innerHTML, 'first second')
  } finally {
    if (previousCss) Object.defineProperty(view, 'CSS', previousCss)
    else Reflect.deleteProperty(view, 'CSS')
    if (previousHighlight) Object.defineProperty(view, 'Highlight', previousHighlight)
    else Reflect.deleteProperty(view, 'Highlight')
  }
})

test('touch dock text actions receive a selection before dismissal and formatting stays icon-only', async () => {
  const root = document.createElement('p')
  root.textContent = 'passage'
  const range = indexTextRanges(root).range(0, 7)!
  const events: string[] = []
  await withMountedRoot(<SelectionAskBar open placement="bottom-dock" selectionRange={range} selectionText="passage"
    textActions={[{ id: 'comment', icon: 'message-square', label: 'Comment', onSelect: (text, selection) => {
      assert.ok(selection === range)
      events.push(text)
    } }]}
    actions={[{ id: 'bold', icon: 'bold', label: 'Bold', onSelect: () => {} }]} onDismiss={() => events.push('dismiss')} />,
  async ({ host }) => {
    const action = mustQuery(host, '[data-selection-action="comment"]')
    assert.equal(action.textContent, 'Comment')
    assert.equal(mustQuery(host, '[data-selection-action="bold"]').textContent, '')
    await actClick(action)
    assert.deepEqual(events, ['passage', 'dismiss'])
  })
})
