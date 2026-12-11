/**
 * Shared navigation gesture primitives (`@helmx/ui`):
 * - Platform-aware `isPinnedOpenClick` & `isSplitOpenKey` (Apple: `Cmd && !Ctrl`,
 *   non-Apple / SSR: `Ctrl && !Cmd`, preventing macOS `Control+Click` context-menu conflict);
 * - `isSplitOpenClick` (`Shift + Click`);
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

test('click and keyboard modifier predicates enforce platform-aware Mod and IME composition guards', () => {
  const base = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }

  // Non-Apple / SSR (`apple: false`): Ctrl only (Meta alone or Ctrl+Meta rejected)
  assert.equal(isPinnedOpenClick({ ...base, ctrlKey: true }, { apple: false }), true)
  assert.equal(isPinnedOpenClick({ ...base, metaKey: true }, { apple: false }), false)
  assert.equal(isPinnedOpenClick({ ...base, ctrlKey: true, metaKey: true }, { apple: false }), false)
  assert.equal(isPinnedOpenClick({ ...base, ctrlKey: true, shiftKey: true }, { apple: false }), false)
  assert.equal(isPinnedOpenClick({ ...base, ctrlKey: true, altKey: true }, { apple: false }), false)

  assert.equal(isSplitOpenKey({ ...base, key: 'Enter', ctrlKey: true }, { apple: false }), true)
  assert.equal(isSplitOpenKey({ ...base, key: 'Enter', metaKey: true }, { apple: false }), false)
  assert.equal(
    isSplitOpenKey({ ...base, key: 'Enter', ctrlKey: true, metaKey: true }, { apple: false }),
    false,
  )

  // Apple (`apple: true`): Cmd only — macOS Control+Click must NEVER trigger pinned open
  assert.equal(isPinnedOpenClick({ ...base, metaKey: true }, { apple: true }), true)
  assert.equal(
    isPinnedOpenClick({ ...base, ctrlKey: true }, { apple: true }),
    false,
    'macOS Control+Click must not trigger pinned open',
  )
  assert.equal(isPinnedOpenClick({ ...base, metaKey: true, ctrlKey: true }, { apple: true }), false)
  assert.equal(isPinnedOpenClick({ ...base, metaKey: true, shiftKey: true }, { apple: true }), false)
  assert.equal(isPinnedOpenClick({ ...base, metaKey: true, altKey: true }, { apple: true }), false)

  assert.equal(isSplitOpenKey({ ...base, key: 'Enter', metaKey: true }, { apple: true }), true)
  assert.equal(isSplitOpenKey({ ...base, key: 'Enter', ctrlKey: true }, { apple: true }), false)
  assert.equal(
    isSplitOpenKey({ ...base, key: 'Enter', metaKey: true, ctrlKey: true }, { apple: true }),
    false,
  )

  // Shift+Click split open is platform-agnostic
  assert.equal(isSplitOpenClick({ ...base, shiftKey: true }), true)
  assert.equal(isSplitOpenClick({ ...base, shiftKey: true, ctrlKey: true }), false)
  assert.equal(isSplitOpenClick({ ...base, shiftKey: true, metaKey: true }), false)

  // IME composition guards on both platforms
  assert.equal(
    isSplitOpenKey({ ...base, key: 'Enter', ctrlKey: true, isComposing: true }, { apple: false }),
    false,
  )
  assert.equal(
    isSplitOpenKey({ ...base, key: 'Enter', metaKey: true, keyCode: 229 }, { apple: true }),
    false,
  )
  assert.equal(
    isSplitOpenKey(
      { ...base, key: 'Enter', ctrlKey: true, nativeEvent: { isComposing: true } },
      { apple: false },
    ),
    false,
  )
})

test('createNavigableItemHandlers dispatches platform-aware open/pinned/split, IME guard, and macOS Ctrl+Click safety', () => {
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

  // Non-Apple host (Linux / Windows / Node SSR)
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
  nonApple.buttonHandlers.onKeyDown?.({
    key: 'Enter',
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: true,
    preventDefault: () => {},
    stopPropagation: () => {},
  } as never)
  nonApple.buttonHandlers.onKeyDown?.({
    key: 'Enter',
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    preventDefault: () => {},
    stopPropagation: () => {},
  } as never)
  nonApple.buttonHandlers.onKeyDown?.({
    key: 'Enter',
    ctrlKey: false,
    metaKey: true,
    altKey: false,
    shiftKey: false,
    preventDefault: () => {},
    stopPropagation: () => {},
  } as never)

  assert.deepEqual(nonAppleEvents, ['open', 'pinned', 'open', 'split', 'pinned', 'pinned', 'split'])

  // Apple host (macOS): Ctrl+Click must NOT pin; Cmd+Click pins; Cmd+Enter splits
  const appleEvents: string[] = []
  const apple = createNavigableItemHandlers({
    apple: true,
    onOpen: ({ pinned }) => appleEvents.push(pinned ? 'pinned' : 'open'),
    onOpenSplit: () => appleEvents.push('split'),
  })

  apple.buttonHandlers.onClick(makeMouse({ ctrlKey: true }))
  apple.buttonHandlers.onClick(makeMouse({ metaKey: true }))
  apple.buttonHandlers.onKeyDown?.({
    key: 'Enter',
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    preventDefault: () => {},
    stopPropagation: () => {},
  } as never)
  apple.buttonHandlers.onKeyDown?.({
    key: 'Enter',
    ctrlKey: false,
    metaKey: true,
    altKey: false,
    shiftKey: false,
    preventDefault: () => {},
    stopPropagation: () => {},
  } as never)

  assert.deepEqual(appleEvents, ['open', 'pinned', 'split'])
})
