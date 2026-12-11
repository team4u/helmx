/**
 * Shared navigation gesture primitives (`@helmx/ui`):
 * - `isPinnedOpenClick`, `isSplitOpenClick`, `isSplitOpenKey` (with IME composition guard);
 * - `createNavigableItemHandlers` (click / Mod+Click / Shift+Click / dblclick / middle-click / Mod+Enter / disabled);
 * - `UI_SHARED_EXPORTS` registration parity.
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

test('navigation gesture primitives are registered in UI_SHARED_EXPORTS', () => {
  const shared = UI_SHARED_EXPORTS as readonly string[]
  for (const name of [
    'isPinnedOpenClick',
    'isSplitOpenClick',
    'isSplitOpenKey',
    'createNavigableItemHandlers',
  ]) {
    assert.ok(shared.includes(name), `UI_SHARED_EXPORTS must include ${name}`)
  }
})

test('click and keyboard modifier predicates distinguish pinned, split, and IME composition', () => {
  const base = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }
  assert.equal(isPinnedOpenClick({ ...base, ctrlKey: true }), true)
  assert.equal(isPinnedOpenClick({ ...base, metaKey: true }), true)
  assert.equal(isPinnedOpenClick({ ...base, ctrlKey: true, shiftKey: true }), false)
  assert.equal(isSplitOpenClick({ ...base, shiftKey: true }), true)
  assert.equal(isSplitOpenClick({ ...base, shiftKey: true, ctrlKey: true }), false)
  assert.equal(isSplitOpenKey({ ...base, key: 'Enter', ctrlKey: true }), true)
  assert.equal(isSplitOpenKey({ ...base, key: 'Enter', metaKey: true }), true)
  assert.equal(isSplitOpenKey({ ...base, key: 'Enter', ctrlKey: true, isComposing: true }), false)
  assert.equal(isSplitOpenKey({ ...base, key: 'Enter', ctrlKey: true, keyCode: 229 }), false)
  assert.equal(
    isSplitOpenKey({ ...base, key: 'Enter', ctrlKey: true, nativeEvent: { isComposing: true } }),
    false,
  )
})

test('createNavigableItemHandlers dispatches open, pinned, split, IME guard, and disabled states', () => {
  const events: string[] = []
  const { buttonHandlers } = createNavigableItemHandlers({
    onOpen: ({ pinned }) => events.push(pinned ? 'pinned' : 'open'),
    onOpenSplit: () => events.push('split'),
  })

  const makeMouse = (overrides: Partial<Record<string, unknown>> = {}) =>
    ({
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      button: 0,
      preventDefault: () => {},
      ...overrides,
    }) as never

  buttonHandlers.onClick(makeMouse())
  buttonHandlers.onClick(makeMouse({ ctrlKey: true }))
  buttonHandlers.onClick(makeMouse({ shiftKey: true }))
  buttonHandlers.onDoubleClick()
  buttonHandlers.onAuxClick(makeMouse({ button: 1 }))
  buttonHandlers.onKeyDown?.({
    key: 'Enter',
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: true,
    preventDefault: () => {},
    stopPropagation: () => {},
  } as never)
  buttonHandlers.onKeyDown?.({
    key: 'Enter',
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    preventDefault: () => {},
    stopPropagation: () => {},
  } as never)

  assert.deepEqual(events, ['open', 'pinned', 'split', 'pinned', 'pinned', 'split'])
})
