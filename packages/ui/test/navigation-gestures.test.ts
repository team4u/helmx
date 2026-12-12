/**
 * Shared navigation gesture primitives (`@helmx/ui`):
 * platform-aware `isPinnedOpenClick` / `isSplitOpenKey`, `isSplitOpenClick`,
 * `createNavigableItemHandlers`, and `UI_SHARED_EXPORTS` parity.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import {
  createNavigableItemHandlers,
  isPinnedOpenClick,
  isSplitOpenClick,
  isSplitOpenKey,
} from '../src/index.js'

const BASE_MODS = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }

test('navigation gesture primitives are registered in UI_SHARED_EXPORTS', () => {
  const shared = UI_SHARED_EXPORTS as readonly string[]
  for (const name of ['isPinnedOpenClick', 'isSplitOpenClick', 'isSplitOpenKey', 'createNavigableItemHandlers']) {
    assert.ok(shared.includes(name))
  }
})

test('click and keyboard modifier predicates enforce platform-aware Mod and IME guards', () => {
  for (const [mods, apple, expected] of [
    [{ ctrlKey: true }, false, true],
    [{ metaKey: true }, false, false],
    [{ ctrlKey: true, metaKey: true }, false, false],
    [{ ctrlKey: true, shiftKey: true }, false, false],
    [{ ctrlKey: true, altKey: true }, false, false],
    [{ metaKey: true }, true, true],
    [{ ctrlKey: true }, true, false],
    [{ metaKey: true, ctrlKey: true }, true, false],
    [{ metaKey: true, shiftKey: true }, true, false],
    [{ metaKey: true, altKey: true }, true, false],
  ] as const) {
    assert.equal(isPinnedOpenClick({ ...BASE_MODS, ...mods }, { apple }), expected)
  }

  for (const [mods, apple, expected] of [
    [{ ctrlKey: true }, false, true],
    [{ metaKey: true }, false, false],
    [{ ctrlKey: true, metaKey: true }, false, false],
    [{ metaKey: true }, true, true],
    [{ ctrlKey: true }, true, false],
    [{ metaKey: true, ctrlKey: true }, true, false],
    [{ ctrlKey: true, isComposing: true }, false, false],
    [{ metaKey: true, keyCode: 229 }, true, false],
    [{ ctrlKey: true, nativeEvent: { isComposing: true } }, false, false],
  ] as const) {
    assert.equal(isSplitOpenKey({ ...BASE_MODS, key: 'Enter', ...mods }, { apple }), expected)
  }

  assert.equal(isSplitOpenClick({ ...BASE_MODS, shiftKey: true }), true)
  assert.equal(isSplitOpenClick({ ...BASE_MODS, shiftKey: true, ctrlKey: true }), false)
  assert.equal(isSplitOpenClick({ ...BASE_MODS, shiftKey: true, metaKey: true }), false)
})

test('createNavigableItemHandlers dispatches platform-aware open/pinned/split and IME guards', () => {
  const makeMouse = (overrides: Record<string, unknown> = {}) =>
    ({ ...BASE_MODS, button: 0, preventDefault: () => {}, ...overrides }) as never
  const makeKey = (overrides: Record<string, unknown> = {}) =>
    ({ ...BASE_MODS, key: 'Enter', preventDefault: () => {}, stopPropagation: () => {}, ...overrides }) as never

  const nonAppleEvents: string[] = []
  const nonApple = createNavigableItemHandlers({
    apple: false,
    onOpen: ({ pinned }) => nonAppleEvents.push(pinned ? 'pinned' : 'open'),
    onOpenSplit: () => nonAppleEvents.push('split'),
  })
  nonApple.buttonHandlers.onClick(makeMouse())
  nonApple.buttonHandlers.onClick(makeMouse({ ctrlKey: true }))
  nonApple.buttonHandlers.onClick(makeMouse({ metaKey: true }))
  nonApple.buttonHandlers.onClick(makeMouse({ shiftKey: true }))
  nonApple.buttonHandlers.onDoubleClick()
  nonApple.buttonHandlers.onAuxClick(makeMouse({ button: 1 }))
  nonApple.buttonHandlers.onKeyDown?.(makeKey({ ctrlKey: true, isComposing: true }))
  nonApple.buttonHandlers.onKeyDown?.(makeKey({ ctrlKey: true }))
  nonApple.buttonHandlers.onKeyDown?.(makeKey({ metaKey: true }))
  assert.deepEqual(nonAppleEvents, ['open', 'pinned', 'open', 'split', 'pinned', 'pinned', 'split'])

  const appleEvents: string[] = []
  const apple = createNavigableItemHandlers({
    apple: true,
    onOpen: ({ pinned }) => appleEvents.push(pinned ? 'pinned' : 'open'),
    onOpenSplit: () => appleEvents.push('split'),
  })
  apple.buttonHandlers.onClick(makeMouse({ ctrlKey: true }))
  apple.buttonHandlers.onClick(makeMouse({ metaKey: true }))
  apple.buttonHandlers.onKeyDown?.(makeKey({ ctrlKey: true }))
  apple.buttonHandlers.onKeyDown?.(makeKey({ metaKey: true }))
  assert.deepEqual(appleEvents, ['open', 'pinned', 'split'])
})
