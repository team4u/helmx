/**
 * Sidebar keyboard helpers (`shell/sidebar-keyboard.ts`): the DOM-only auxiliary
 * arrow semantics layered on the shared roving hook — ArrowRight reaches a row's
 * trailing action trigger, ArrowLeft returns to the row, ArrowLeft / ArrowRight
 * on a working-set group header collapse / expand it, and modifier chords
 * (Alt+ArrowUp host shortcut) or IME composition never trigger.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SIDEBAR_WORKING_SET_ROVING_SELECTOR, handleSidebarNavKeys } from '../src/shell/sidebar-keyboard.js'

interface FakeEventOptions {
  key: string
  altKey?: boolean
  ctrlKey?: boolean
  isComposing?: boolean
  defaultPrevented?: boolean
}

function press(target: Element, options: FakeEventOptions): { handled: boolean; defaultPrevented: boolean } {
  const native = new KeyboardEvent('keydown', {
    key: options.key,
    bubbles: true,
    cancelable: true,
    altKey: options.altKey ?? false,
    ctrlKey: options.ctrlKey ?? false,
  })
  Object.defineProperty(native, 'isComposing', { value: options.isComposing ?? false })
  if (options.defaultPrevented) native.preventDefault()
  const event = {
    key: native.key,
    altKey: native.altKey,
    ctrlKey: native.ctrlKey,
    metaKey: false,
    shiftKey: false,
    nativeEvent: native,
    target,
    currentTarget: target,
    defaultPrevented: native.defaultPrevented,
    preventDefault: () => native.preventDefault(),
  } as unknown as Parameters<typeof handleSidebarNavKeys>[0]
  const handled = handleSidebarNavKeys(event)
  return { handled, defaultPrevented: native.defaultPrevented }
}

interface SidebarKeyboardFixture {
  root: HTMLElement
  main: HTMLButtonElement
  trigger: HTMLButtonElement
  toggle: HTMLButtonElement
  other: HTMLButtonElement
  split: HTMLButtonElement
}

function buildFixture(): SidebarKeyboardFixture {
  const root = document.createElement('div')
  root.innerHTML = `
    <section>
      <div class="sidebar-overview-section-head">
        <button type="button" class="sidebar-overview-section-toggle" aria-expanded="true"><span>空闲</span><span class="sidebar-overview-section-count">2</span></button>
      </div>
      <div class="sidebar-overview-list">
        <div class="nav-item sidebar-overview-item">
          <button type="button" class="nav-item-main nav-open">工作</button>
          <span class="nav-item-meta"><span class="nav-item-row-actions"><button type="button" class="btn">会话 #7 会话操作</button></span></span>
        </div>
        <div class="nav-item nav-item-sub sidebar-overview-descendant">
          <button type="button" class="nav-item-main nav-open">child</button>
        </div>
        <div class="nav-item">
          <button type="button" class="nav-item-main nav-open">视图</button>
          <span class="nav-item-meta"><span class="sidebar-split-action"><button type="button" class="btn">分屏</button></span></span>
        </div>
      </div>
    </section>
  `
  document.body.appendChild(root)
  const toggle = root.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')!
  const [main, , view] = Array.from(root.querySelectorAll<HTMLButtonElement>('.nav-open')) as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement]
  const trigger = root.querySelector<HTMLButtonElement>('.nav-item-row-actions button')!
  const split = root.querySelector<HTMLButtonElement>('.sidebar-split-action button')!
  return { root, main, trigger, toggle, other: view, split }
}

test('sidebar-keyboard: ArrowRight focuses the trailing action trigger, ArrowLeft returns, headers collapse/expand, modifiers and IME are ignored', () => {
  const fx = buildFixture()
  const { split } = fx
  const toggles: boolean[] = []
  // Stand-in for the React state flip: each click toggles aria-expanded like the real header.
  fx.toggle.addEventListener('click', () => {
    const expanded = fx.toggle.getAttribute('aria-expanded') === 'true'
    toggles.push(expanded)
    fx.toggle.setAttribute('aria-expanded', expanded ? 'false' : 'true')
  })

  // ArrowRight on the row main button -> actions trigger; ArrowLeft on the trigger -> back.
  fx.main.focus()
  const right = press(fx.main, { key: 'ArrowRight' })
  assert.ok(right.handled === true && right.defaultPrevented === true)
  assert.ok(document.activeElement === fx.trigger)
  const left = press(fx.trigger, { key: 'ArrowLeft' })
  assert.ok(left.handled === true)
  assert.ok(document.activeElement === fx.main)
  // ArrowLeft on the row itself (not inside the actions) is left to the browser.
  assert.ok(press(fx.main, { key: 'ArrowLeft' }).handled === false)
  // ArrowRight inside the actions cluster is not consumed twice.
  assert.ok(press(fx.trigger, { key: 'ArrowRight' }).handled === false)
  // Split toggles in the views list follow the same grammar.
  assert.ok(press(fx.other, { key: 'ArrowRight' }).handled === true)
  assert.ok(document.activeElement === split)
  assert.ok(press(split, { key: 'ArrowLeft' }).handled === true)
  assert.ok(document.activeElement === fx.other)

  // Group header: ArrowLeft collapses, ArrowRight expands; the opposite key is a no-op.
  assert.ok(press(fx.toggle, { key: 'ArrowLeft' }).handled === true)
  assert.ok(press(fx.toggle, { key: 'ArrowLeft' }).handled === false)
  assert.ok(press(fx.toggle, { key: 'ArrowRight' }).handled === true)
  assert.ok(press(fx.toggle, { key: 'ArrowRight' }).handled === false)
  assert.ok(toggles.length === 2)

  // Guards: Alt chord (host prev/next conversation), IME composition and already-prevented events.
  fx.main.focus()
  assert.ok(press(fx.main, { key: 'ArrowRight', altKey: true }).handled === false)
  assert.ok(press(fx.main, { key: 'ArrowRight', ctrlKey: true }).handled === false)
  assert.ok(press(fx.main, { key: 'ArrowRight', isComposing: true }).handled === false)
  assert.ok(press(fx.main, { key: 'ArrowRight', defaultPrevented: true }).handled === false)
  assert.ok(press(fx.main, { key: 'Enter' }).handled === false)
  assert.ok(document.activeElement === fx.main)

  // Roving selector covers group headers and row main buttons in DOM order.
  const roving = Array.from(fx.root.querySelectorAll(SIDEBAR_WORKING_SET_ROVING_SELECTOR)).map((el) => el.textContent?.trim())
  assert.deepEqual(roving, ['空闲2', '工作', 'child', '视图'])
  fx.root.remove()
})

test('sidebar-keyboard: ArrowRight/ArrowLeft traverse profile + button and descendant-expand pill without adding Tab stops', () => {
  const root = document.createElement('div')
  root.innerHTML = `
    <section>
      <div class="sidebar-overview-section-head">
        <button type="button" class="sidebar-overview-section-toggle" aria-expanded="true">Coder</button>
        <button type="button" class="sidebar-section-new-topic-btn" tabindex="-1">+</button>
      </div>
      <div class="sidebar-overview-list">
        <div class="nav-item sidebar-overview-item">
          <button type="button" class="nav-item-main nav-open">Root Topic</button>
          <span class="nav-item-meta"><span class="nav-item-row-actions"><button type="button" tabindex="-1">...</button></span></span>
          <div class="sidebar-overview-meta">
            <button type="button" class="sidebar-overview-desc-toggle" tabindex="-1">2</button>
          </div>
        </div>
      </div>
    </section>
  `
  document.body.appendChild(root)
  try {
    const toggle = root.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')!
    const plusBtn = root.querySelector<HTMLButtonElement>('.sidebar-section-new-topic-btn')!
    const main = root.querySelector<HTMLButtonElement>('.nav-open')!
    const menuBtn = root.querySelector<HTMLButtonElement>('.nav-item-row-actions button')!
    const descBtn = root.querySelector<HTMLButtonElement>('.sidebar-overview-desc-toggle')!

    // Expanded section toggle -> ArrowRight enters profile + button; ArrowLeft returns
    toggle.focus()
    assert.equal(press(toggle, { key: 'ArrowRight' }).handled, true)
    assert.ok(document.activeElement === plusBtn)
    assert.equal(press(plusBtn, { key: 'ArrowLeft' }).handled, true)
    assert.ok(document.activeElement === toggle)

    // Row main -> ArrowRight -> ... menu -> ArrowRight -> descendant-expand pill -> ArrowLeft -> ... menu -> ArrowLeft -> main
    main.focus()
    assert.equal(press(main, { key: 'ArrowRight' }).handled, true)
    assert.ok(document.activeElement === menuBtn)
    assert.equal(press(menuBtn, { key: 'ArrowRight' }).handled, true)
    assert.ok(document.activeElement === descBtn)
    assert.equal(press(descBtn, { key: 'ArrowLeft' }).handled, true)
    assert.ok(document.activeElement === menuBtn)
    assert.equal(press(menuBtn, { key: 'ArrowLeft' }).handled, true)
    assert.ok(document.activeElement === main)
  } finally {
    root.remove()
  }
})

test('sidebar-keyboard: ArrowRight reaches group batch check and inline rename inputs are never hijacked', () => {
  const root = document.createElement('div')
  root.innerHTML = `
    <section>
      <div class="sidebar-overview-section-head">
        <button type="button" class="sidebar-overview-section-toggle" aria-expanded="true">Today</button>
        <button type="button" class="sidebar-group-batch-check" tabindex="-1">Select</button>
      </div>
      <div class="sidebar-overview-list">
        <div class="nav-item sidebar-overview-item is-renaming">
          <input type="text" class="sidebar-rename-input" value="Draft Title" />
          <span class="nav-item-meta"><span class="nav-item-row-actions"><button type="button" tabindex="-1">...</button></span></span>
        </div>
      </div>
    </section>
  `
  document.body.appendChild(root)
  try {
    const toggle = root.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')!
    const batchCheck = root.querySelector<HTMLButtonElement>('.sidebar-group-batch-check')!
    const input = root.querySelector<HTMLInputElement>('.sidebar-rename-input')!

    toggle.focus()
    assert.equal(press(toggle, { key: 'ArrowRight' }).handled, true)
    assert.ok(document.activeElement === batchCheck)
    assert.equal(press(batchCheck, { key: 'ArrowLeft' }).handled, true)
    assert.ok(document.activeElement === toggle)

    input.focus()
    assert.equal(press(input, { key: 'ArrowLeft' }).handled, false)
    assert.equal(press(input, { key: 'ArrowRight' }).handled, false)
    assert.ok(document.activeElement === input)
  } finally {
    root.remove()
  }
})
