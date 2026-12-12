/**
 * Shared browser input guards (`@helmx/ui`):
 * - `UI_SHARED_EXPORTS` registration & disjointness from `PLUGIN_CLIENT_SHARED_EXPORTS`;
 * - `isImeComposingEvent`: native & React synthetic events, `keyCode === 229` vs `blockProcessKeyCode: false`
 *   for idle IME modifier chords (`key: 'Process', keyCode: 229, isComposing: false`);
 * - `isElementVisibleInDocument`: disconnected / `stopAt`, `hidden` property & attribute (incl. `until-found`),
 *   `inert`, `aria-hidden="true"`, inline/computed `display: none`, computed `visibility: hidden | collapse`,
 *   and pure-Node duck-typed elements;
 * - `isEditableTarget`: `<input>`, `<textarea>`, optional `<select>`, optional `[role="textbox"]`,
 *   Text nodes inside editable controls, `contenteditable` inheritance (`""`, `"true"`, `"plaintext-only"`,
 *   `"inherit"`), explicit `contenteditable="false"` islands, nested `<input>` inside `contenteditable="false"`,
 *   and `isContentEditable` fallback.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { PLUGIN_CLIENT_SHARED_EXPORTS, UI_SHARED_EXPORTS } from '@helmx/protocol'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import {
  isEditableContextMenuTarget,
  isEditableTarget,
  isElementVisibleInDocument,
  isImeComposingEvent,
} from '../src/index.js'

ensureHappyDom()

afterEach(() => {
  resetHappyDom()
})

test('input guard helpers are registered in UI_SHARED_EXPORTS and disjoint from PLUGIN_CLIENT_SHARED_EXPORTS', () => {
  const sharedUi = UI_SHARED_EXPORTS as readonly string[]
  const sharedClient = PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]
  for (const symbol of [
    'isImeComposingEvent',
    'isElementVisibleInDocument',
    'isEditableTarget',
  ]) {
    assert.ok(sharedUi.includes(symbol), `UI_SHARED_EXPORTS must include ${symbol}`)
    assert.equal(
      sharedClient.includes(symbol),
      false,
      `PLUGIN_CLIENT_SHARED_EXPORTS must not include @helmx/ui guard ${symbol}`,
    )
  }
})

test('isImeComposingEvent handles native/synthetic events, keyCode 229, and blockProcessKeyCode', () => {
  assert.equal(isImeComposingEvent(null), false)
  assert.equal(isImeComposingEvent(undefined), false)
  assert.equal(isImeComposingEvent({}), false)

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

  // React SyntheticEvent shapes (isComposing lives on nativeEvent)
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

  // Idle IME modifier chord (`Process` + `keyCode: 229` + `isComposing: false`)
  const idleImeChord = new KeyboardEvent('keydown', {
    key: 'Process',
    code: 'KeyI',
    keyCode: 229,
    ctrlKey: true,
    isComposing: false,
  })
  assert.equal(isImeComposingEvent(idleImeChord), true, 'default blocks legacy keyCode 229')
  assert.equal(
    isImeComposingEvent(idleImeChord, { blockProcessKeyCode: false }),
    false,
    'blockProcessKeyCode: false lets idle IME modifier chords pass',
  )
  assert.equal(
    isImeComposingEvent(
      { keyCode: 229, nativeEvent: { isComposing: true, keyCode: 229 } },
      { blockProcessKeyCode: false },
    ),
    true,
    'active composition is always blocked even when blockProcessKeyCode is false',
  )
})

test('isElementVisibleInDocument honors connection, stopAt, hidden, inert, aria-hidden, display, visibility, and mocks', () => {
  assert.equal(isElementVisibleInDocument(null), false)
  assert.equal(isElementVisibleInDocument(undefined), false)

  const root = document.createElement('div')
  const wrap = document.createElement('div')
  const child = document.createElement('button')
  wrap.appendChild(child)
  root.appendChild(wrap)

  // Disconnected element: false without stopAt, true when bounded by stopAt
  assert.equal(isElementVisibleInDocument(child), false)
  assert.equal(isElementVisibleInDocument(child, { stopAt: root }), true)
  root.style.display = 'none'
  assert.equal(
    isElementVisibleInDocument(child, { stopAt: root }),
    true,
    'stopAt itself is not inspected',
  )
  root.style.display = ''

  document.body.appendChild(root)
  assert.equal(isElementVisibleInDocument(child), true)

  // hidden property and attribute (including hidden="until-found")
  wrap.hidden = true
  assert.equal(isElementVisibleInDocument(child), false)
  wrap.hidden = false
  assert.equal(isElementVisibleInDocument(child), true)
  wrap.setAttribute('hidden', 'until-found')
  assert.equal(isElementVisibleInDocument(child), false)
  wrap.removeAttribute('hidden')

  // inert (opt-in)
  wrap.setAttribute('inert', '')
  assert.equal(isElementVisibleInDocument(child), true, 'inert ignored when checkInert is omitted')
  assert.equal(isElementVisibleInDocument(child, { checkInert: true }), false)
  wrap.removeAttribute('inert')

  // aria-hidden="true" (opt-in)
  wrap.setAttribute('aria-hidden', 'true')
  assert.equal(
    isElementVisibleInDocument(child),
    true,
    'aria-hidden ignored when checkAriaHidden is omitted',
  )
  assert.equal(isElementVisibleInDocument(child, { checkAriaHidden: true }), false)
  wrap.removeAttribute('aria-hidden')

  // display: none (inline and computed)
  wrap.style.display = 'none'
  assert.equal(isElementVisibleInDocument(child), false)
  wrap.style.display = ''

  // visibility: hidden and collapse (opt-in)
  wrap.style.visibility = 'hidden'
  assert.equal(isElementVisibleInDocument(child), true)
  assert.equal(isElementVisibleInDocument(child, { checkVisibilityStyle: true }), false)
  wrap.style.visibility = 'collapse'
  assert.equal(isElementVisibleInDocument(child, { checkVisibilityStyle: true }), false)
  wrap.style.visibility = ''

  // Pure duck-typed element without hasAttribute / getAttribute / ownerDocument
  const hiddenParent = { hidden: false, style: { display: 'none' }, parentElement: null }
  const mockVisible = { isConnected: true, parentElement: null } as unknown as Element
  const mockHidden = { isConnected: true, parentElement: hiddenParent } as unknown as Element
  assert.equal(
    isElementVisibleInDocument(mockVisible, {
      checkInert: true,
      checkAriaHidden: true,
      checkVisibilityStyle: true,
    }),
    true,
  )
  assert.equal(isElementVisibleInDocument(mockHidden), false)
})

test('isEditableTarget covers form controls, roles, text nodes, and contenteditable inheritance/opt-out', () => {
  assert.equal(isEditableTarget(null), false)
  assert.equal(isEditableTarget(undefined), false)
  assert.equal(isEditableTarget(window), false)
  assert.equal(isEditableTarget(document), false)

  const container = document.createElement('div')
  const input = document.createElement('input')
  const textarea = document.createElement('textarea')
  const select = document.createElement('select')
  const option = document.createElement('option')
  select.appendChild(option)
  const button = document.createElement('button')
  const plain = document.createElement('div')
  const roleTextbox = document.createElement('div')
  roleTextbox.setAttribute('role', 'textbox')
  const roleTextboxChild = document.createElement('span')
  roleTextbox.appendChild(roleTextboxChild)

  const ceRoot = document.createElement('div')
  ceRoot.setAttribute('contenteditable', 'true')
  const ceChild = document.createElement('span')
  ceChild.textContent = 'rich'
  ceRoot.appendChild(ceChild)

  const ceFalseIsland = document.createElement('span')
  ceFalseIsland.setAttribute('contenteditable', 'false')
  const ceFalseInner = document.createElement('b')
  ceFalseInner.textContent = 'chip'
  const nestedInputInFalse = document.createElement('input')
  ceFalseIsland.append(ceFalseInner, nestedInputInFalse)
  ceRoot.appendChild(ceFalseIsland)

  const ceInheritInsideTrue = document.createElement('span')
  ceInheritInsideTrue.setAttribute('contenteditable', 'inherit')
  const ceInheritTrueChild = document.createElement('em')
  ceInheritInsideTrue.appendChild(ceInheritTrueChild)
  ceRoot.appendChild(ceInheritInsideTrue)

  const ceFalseRoot = document.createElement('div')
  ceFalseRoot.setAttribute('contenteditable', 'false')
  const ceInheritInsideFalse = document.createElement('span')
  ceInheritInsideFalse.setAttribute('contenteditable', 'inherit')
  ceFalseRoot.appendChild(ceInheritInsideFalse)

  const ceEmpty = document.createElement('div')
  ceEmpty.setAttribute('contenteditable', '')
  const cePlaintext = document.createElement('div')
  cePlaintext.setAttribute('contenteditable', 'plaintext-only')
  const ceStandaloneInherit = document.createElement('div')
  ceStandaloneInherit.setAttribute('contenteditable', 'inherit')

  container.append(
    input,
    textarea,
    select,
    button,
    plain,
    roleTextbox,
    ceRoot,
    ceFalseRoot,
    ceEmpty,
    cePlaintext,
    ceStandaloneInherit,
  )
  document.body.appendChild(container)

  assert.equal(isEditableTarget(input), true)
  assert.equal(isEditableTarget(textarea), true)
  assert.equal(isEditableTarget(select), true)
  assert.equal(isEditableTarget(option), true)
  assert.equal(isEditableTarget(select, { includeSelect: false }), false)
  assert.equal(isEditableTarget(option, { includeSelect: false }), false)
  assert.equal(isEditableContextMenuTarget(select), false)
  assert.equal(isEditableTarget(button), false)
  assert.equal(isEditableTarget(plain), false)

  // ARIA role="textbox" is opt-in
  assert.equal(isEditableTarget(roleTextbox), false)
  assert.equal(isEditableTarget(roleTextboxChild), false)
  assert.equal(isEditableTarget(roleTextbox, { includeRoleTextbox: true }), true)
  assert.equal(isEditableTarget(roleTextboxChild, { includeRoleTextbox: true }), true)

  // contenteditable inheritance, explicit false island, nested input, inherit, empty, plaintext-only
  assert.equal(isEditableTarget(ceRoot), true)
  assert.equal(isEditableTarget(ceChild), true)
  assert.equal(isEditableTarget(ceChild.firstChild), true, 'Text node inside contenteditable is editable')
  assert.equal(isEditableTarget(ceFalseIsland), false, 'contenteditable="false" opts out inside editable parent')
  assert.equal(isEditableTarget(ceFalseInner), false, 'descendant of contenteditable="false" opts out')
  assert.equal(isEditableTarget(ceFalseInner.firstChild), false, 'Text node inside contenteditable="false" opts out')
  assert.equal(
    isEditableTarget(nestedInputInFalse),
    true,
    'native <input> inside contenteditable="false" remains editable',
  )
  assert.equal(isEditableTarget(ceInheritInsideTrue), true, 'contenteditable="inherit" inherits true ancestor')
  assert.equal(isEditableTarget(ceInheritTrueChild), true)
  assert.equal(isEditableTarget(ceInheritInsideFalse), false, 'contenteditable="inherit" inherits false ancestor')
  assert.equal(isEditableTarget(ceEmpty), true, 'empty contenteditable="" is editable')
  assert.equal(isEditableTarget(cePlaintext), true, 'contenteditable="plaintext-only" is editable')
  assert.equal(isEditableTarget(ceStandaloneInherit), false, 'root contenteditable="inherit" is not editable')

  // Fallback to runtime isContentEditable property when no attribute is present
  const dynamicEditable = document.createElement('div')
  Object.defineProperty(dynamicEditable, 'isContentEditable', { value: true, configurable: true })
  assert.equal(isEditableTarget(dynamicEditable), true)
})
