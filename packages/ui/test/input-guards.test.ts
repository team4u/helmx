/**
 * Shared browser input guards (`@helmx/ui`):
 * - `UI_SHARED_EXPORTS` registration & disjointness from `PLUGIN_CLIENT_SHARED_EXPORTS`;
 * - `isImeComposingEvent` & mutable `ImeComposingEventLike`: native & React synthetic events,
 *   OR semantics on conflicting synthetic flags, `keyCode === 229` vs `blockProcessKeyCode: false`
 *   for idle IME modifier chords (`key: 'Process', keyCode: 229, isComposing: false`);
 * - `isElementVisibleInDocument`: disconnected / `stopAt`, boolean `hidden` vs `hidden="until-found"`,
 *   `inert`, `aria-hidden="true"`, inline/computed `display: none`, computed `visibility: hidden`
 *   (`checkVisibilityStyle`) vs `visibility: collapse` (`checkVisibilityCollapse`), and pure-Node
 *   duck-typed elements; plus `isElementVisiblyFocusable` baseline boundary parity;
 * - `isEditableTarget` & public `isEditableContextMenuTarget`: `<input>`, `<textarea>`, `<select>`,
 *   opt-in `[role="textbox"]`, non-`"false"` `[contenteditable]` inheritance & opt-out islands,
 *   and unchanged public `isEditableContextMenuTarget` behavior (`contenteditable="FALSE"` & Text nodes).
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
  type ImeComposingEventLike,
} from '../src/index.js'
import { isElementVisiblyFocusable } from '../src/primitives/primitive-helpers.js'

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

test('isImeComposingEvent preserves mutable ImeComposingEventLike, OR semantics, keyCode 229, and blockProcessKeyCode', () => {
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
    '@helmx/ui public isImeComposingEvent preserves OR semantics across top-level and nativeEvent flags',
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

test('isElementVisibleInDocument honors connection, stopAt, hidden, inert, aria-hidden, display, visibility vs collapse, and mocks', () => {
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

  // boolean hidden property vs hidden="until-found" attribute (preserves baseline DOM visibility vs focusable boundary)
  wrap.hidden = true
  assert.equal(isElementVisibleInDocument(child), false)
  assert.equal(isElementVisiblyFocusable(child), false)
  wrap.hidden = false
  assert.equal(isElementVisibleInDocument(child), true)
  assert.equal(isElementVisiblyFocusable(child), true)
  // Real browsers reflect hidden="until-found" as the string 'until-found' (not boolean true)
  const untilFoundWrap = document.createElement('div')
  untilFoundWrap.setAttribute('hidden', 'until-found')
  Object.defineProperty(untilFoundWrap, 'hidden', { value: 'until-found', configurable: true })
  const untilFoundBtn = document.createElement('button')
  untilFoundWrap.appendChild(untilFoundBtn)
  document.body.appendChild(untilFoundWrap)
  assert.equal(
    isElementVisibleInDocument(untilFoundBtn),
    true,
    'isElementVisibleInDocument matches baseline el.hidden === true semantics for hidden="until-found"',
  )
  assert.equal(
    isElementVisiblyFocusable(untilFoundBtn),
    false,
    'isElementVisiblyFocusable retains closest([hidden]) behavior for hidden="until-found"',
  )
  untilFoundWrap.remove()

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

  // visibility: hidden (checkVisibilityStyle) vs visibility: collapse (checkVisibilityCollapse)
  wrap.style.visibility = 'hidden'
  assert.equal(isElementVisibleInDocument(child), true)
  assert.equal(isElementVisibleInDocument(child, { checkVisibilityStyle: true }), false)
  wrap.style.visibility = 'collapse'
  assert.equal(
    isElementVisibleInDocument(child, { checkVisibilityStyle: true }),
    true,
    'checkVisibilityStyle alone checks visibility: hidden without expanding to collapse (Web/Notes parity)',
  )
  assert.equal(
    isElementVisibleInDocument(child, { checkVisibilityStyle: true, checkVisibilityCollapse: true }),
    false,
    'checkVisibilityCollapse opts into visibility: collapse (Terminal parity)',
  )
  wrap.style.visibility = ''

  // isElementVisiblyFocusable keeps document.body stop boundary for computed styles
  document.body.style.display = 'none'
  try {
    assert.equal(
      isElementVisibleInDocument(child),
      false,
      'isElementVisibleInDocument inspects document.body',
    )
    assert.equal(
      isElementVisiblyFocusable(child),
      true,
      'isElementVisiblyFocusable stops computed-style walk before document.body',
    )
  } finally {
    document.body.style.display = ''
  }

  // Pure duck-typed element without hasAttribute / getAttribute / ownerDocument
  const hiddenParent = { hidden: false, style: { display: 'none' }, parentElement: null }
  const mockVisible = { isConnected: true, parentElement: null } as unknown as Element
  const mockHidden = { isConnected: true, parentElement: hiddenParent } as unknown as Element
  assert.equal(
    isElementVisibleInDocument(mockVisible, {
      checkInert: true,
      checkAriaHidden: true,
      checkVisibilityStyle: true,
      checkVisibilityCollapse: true,
    }),
    true,
  )
  assert.equal(isElementVisibleInDocument(mockHidden), false)
})

test('isEditableTarget matches Web/Notes shortcut guards while isEditableContextMenuTarget keeps its public API behavior', () => {
  assert.equal(isEditableTarget(null), false)
  assert.equal(isEditableTarget(undefined), false)
  assert.equal(isEditableTarget(window), false)
  assert.equal(isEditableTarget(document), false)

  const container = document.createElement('div')
  const input = document.createElement('input')
  const textarea = document.createElement('textarea')
  const select = document.createElement('select')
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
  ceFalseIsland.append(ceFalseInner)
  ceRoot.appendChild(ceFalseIsland)

  const ceUpperFalse = document.createElement('div')
  ceUpperFalse.setAttribute('contenteditable', 'FALSE')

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
    ceUpperFalse,
    ceEmpty,
    cePlaintext,
    ceStandaloneInherit,
  )
  document.body.appendChild(container)

  assert.equal(isEditableTarget(input), true)
  assert.equal(isEditableTarget(textarea), true)
  assert.equal(isEditableTarget(select), true)
  assert.equal(isEditableTarget(button), false)
  assert.equal(isEditableTarget(plain), false)

  // ARIA role="textbox" is opt-in
  assert.equal(isEditableTarget(roleTextbox), false)
  assert.equal(isEditableTarget(roleTextboxChild), false)
  assert.equal(isEditableTarget(roleTextbox, { includeRoleTextbox: true }), true)
  assert.equal(isEditableTarget(roleTextboxChild, { includeRoleTextbox: true }), true)

  // contenteditable non-"false" protection matching Web & Notes shortcut guards
  assert.equal(isEditableTarget(ceRoot), true)
  assert.equal(isEditableTarget(ceChild), true)
  assert.equal(isEditableTarget(ceChild.firstChild), false, 'isEditableTarget checks Element targets only')
  assert.equal(isEditableTarget(ceFalseIsland), false, 'contenteditable="false" opts out inside editable parent')
  assert.equal(isEditableTarget(ceFalseInner), false, 'descendant of contenteditable="false" opts out')
  assert.equal(isEditableTarget(ceUpperFalse), false, 'case-insensitive false opts out for shortcut guards')
  assert.equal(isEditableTarget(ceEmpty), true)
  assert.equal(isEditableTarget(cePlaintext), true)
  assert.equal(
    isEditableTarget(ceStandaloneInherit),
    true,
    'non-"false" contenteditable="inherit" preserves Web/Notes baseline shortcut protection',
  )

  // Public isEditableContextMenuTarget remains untouched (Text nodes, no <select>, exact "false" check)
  assert.equal(isEditableContextMenuTarget(select), false)
  assert.equal(isEditableContextMenuTarget(ceChild.firstChild), true)
  assert.equal(isEditableContextMenuTarget(ceFalseIsland), false)
  assert.equal(
    isEditableContextMenuTarget(ceUpperFalse),
    true,
    'public isEditableContextMenuTarget preserves exact baseline !== "false" check',
  )

  // Fallback to runtime isContentEditable property when no attribute is present
  const dynamicEditable = document.createElement('div')
  Object.defineProperty(dynamicEditable, 'isContentEditable', { value: true, configurable: true })
  assert.equal(isEditableTarget(dynamicEditable), true)
})
