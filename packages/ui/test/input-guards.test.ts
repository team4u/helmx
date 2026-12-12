/**
 * Shared IME composition guard (`@helmx/ui`):
 * - `UI_SHARED_EXPORTS` registration & strict disjointness from `PLUGIN_CLIENT_SHARED_EXPORTS`;
 * - Mutable `ImeComposingEventLike` public type compatibility;
 * - Native `KeyboardEvent`, React synthetic `nativeEvent`, WebKit/Safari `keyCode === 229`,
 *   null/undefined safety, and preserved OR semantics across top-level and `nativeEvent` flags.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { PLUGIN_CLIENT_SHARED_EXPORTS, UI_SHARED_EXPORTS } from '@helmx/protocol'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import { isImeComposingEvent, type ImeComposingEventLike } from '../src/index.js'

ensureHappyDom()

afterEach(() => {
  resetHappyDom()
})

test('isImeComposingEvent is registered in UI_SHARED_EXPORTS and disjoint from PLUGIN_CLIENT_SHARED_EXPORTS', () => {
  const sharedUi = UI_SHARED_EXPORTS as readonly string[]
  const sharedClient = PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]
  assert.ok(sharedUi.includes('isImeComposingEvent'), 'UI_SHARED_EXPORTS must include isImeComposingEvent')
  assert.equal(
    sharedClient.includes('isImeComposingEvent'),
    false,
    'PLUGIN_CLIENT_SHARED_EXPORTS must stay disjoint from @helmx/ui isImeComposingEvent',
  )
})

test('isImeComposingEvent preserves mutable ImeComposingEventLike, native/synthetic events, keyCode 229, and OR semantics', () => {
  assert.equal(isImeComposingEvent(null), false)
  assert.equal(isImeComposingEvent(undefined), false)
  assert.equal(isImeComposingEvent({}), false)

  // Public ImeComposingEventLike remains mutable for typed event builders
  const mutableEvent: ImeComposingEventLike = {}
  mutableEvent.isComposing = true
  mutableEvent.keyCode = 13
  mutableEvent.nativeEvent = { isComposing: false, keyCode: 13 }
  mutableEvent.nativeEvent.keyCode = 13
  assert.equal(
    isImeComposingEvent(mutableEvent),
    true,
    '@helmx/ui isImeComposingEvent preserves OR semantics across top-level and nativeEvent flags',
  )

  // Native KeyboardEvent shapes
  assert.equal(
    isImeComposingEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true })),
    true,
  )
  assert.equal(
    isImeComposingEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: false })),
    false,
  )
  assert.equal(
    isImeComposingEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229 })),
    true,
  )

  // React SyntheticEvent shapes (`isComposing` lives on `nativeEvent`)
  assert.equal(
    isImeComposingEvent({ keyCode: 13, nativeEvent: { isComposing: true, keyCode: 13 } }),
    true,
  )
  assert.equal(
    isImeComposingEvent({ keyCode: 13, nativeEvent: { isComposing: false, keyCode: 229 } }),
    true,
  )
  assert.equal(
    isImeComposingEvent({ keyCode: 229, nativeEvent: { isComposing: false, keyCode: 13 } }),
    true,
  )
  assert.equal(
    isImeComposingEvent({ keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } }),
    false,
  )
})
