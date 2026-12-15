import assert from 'node:assert/strict'
import { test } from 'vitest'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import { createNavigableItemHandlers, isPinnedOpenClick, isSplitOpenClick, isSplitOpenKey } from '../src/index.js'

const BASE = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }

test('UI_SHARED_EXPORTS + platform-aware modifier predicates and IME guards', () => {
  const shared = UI_SHARED_EXPORTS as readonly string[]
  for (const name of ['isPinnedOpenClick', 'isSplitOpenClick', 'isSplitOpenKey', 'createNavigableItemHandlers']) assert.ok(shared.includes(name))

  const pinnedCases: ReadonlyArray<[Partial<typeof BASE>, boolean, boolean]> = [
    [{ ctrlKey: true }, false, true], [{ metaKey: true }, false, false], [{ ctrlKey: true, metaKey: true }, false, false],
    [{ ctrlKey: true, shiftKey: true }, false, false], [{ ctrlKey: true, altKey: true }, false, false],
    [{ metaKey: true }, true, true], [{ ctrlKey: true }, true, false], [{ metaKey: true, ctrlKey: true }, true, false],
    [{ metaKey: true, shiftKey: true }, true, false], [{ metaKey: true, altKey: true }, true, false],
  ]
  for (const [mods, apple, expected] of pinnedCases) assert.equal(isPinnedOpenClick({ ...BASE, ...mods }, { apple }), expected)

  const splitKeyCases: ReadonlyArray<[Record<string, unknown>, boolean, boolean]> = [
    [{ ctrlKey: true }, false, true], [{ metaKey: true }, false, false], [{ ctrlKey: true, metaKey: true }, false, false],
    [{ metaKey: true }, true, true], [{ ctrlKey: true }, true, false], [{ metaKey: true, ctrlKey: true }, true, false],
    [{ ctrlKey: true, isComposing: true }, false, false], [{ metaKey: true, keyCode: 229 }, true, false],
    [{ ctrlKey: true, nativeEvent: { isComposing: true } }, false, false],
  ]
  for (const [mods, apple, expected] of splitKeyCases) assert.equal(isSplitOpenKey({ ...BASE, key: 'Enter', ...mods }, { apple }), expected)

  for (const [mods, expected] of [
    [{ shiftKey: true }, true], [{ shiftKey: true, ctrlKey: true }, false], [{ shiftKey: true, metaKey: true }, false],
  ] as const) assert.equal(isSplitOpenClick({ ...BASE, ...mods }), expected)
})

test('createNavigableItemHandlers dispatches platform-aware open/pinned/split and IME guards', () => {
  const m = (o: Record<string, unknown> = {}) => ({ ...BASE, button: 0, preventDefault: () => {}, ...o }) as never
  const k = (o: Record<string, unknown> = {}) => ({ ...BASE, key: 'Enter', preventDefault: () => {}, stopPropagation: () => {}, ...o }) as never
  const run = (apple: boolean, fire: (h: ReturnType<typeof createNavigableItemHandlers>['buttonHandlers']) => void) => {
    const out: string[] = []
    fire(createNavigableItemHandlers({ apple, onOpen: ({ pinned }) => out.push(pinned ? 'pinned' : 'open'), onOpenSplit: () => out.push('split') }).buttonHandlers)
    return out
  }
  assert.deepEqual(run(false, (h) => {
    for (const o of [{}, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) h.onClick(m(o))
    h.onDoubleClick(); h.onAuxClick(m({ button: 1 }))
    for (const o of [{ ctrlKey: true, isComposing: true }, { ctrlKey: true }, { metaKey: true }]) h.onKeyDown?.(k(o))
  }), ['open', 'pinned', 'open', 'split', 'pinned', 'pinned', 'split'])
  assert.deepEqual(run(true, (h) => {
    for (const o of [{ ctrlKey: true }, { metaKey: true }]) { h.onClick(m(o)); h.onKeyDown?.(k(o)) }
  }), ['open', 'pinned', 'split'])
})
