import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SIDEBAR_WORKING_SET_ROVING_SELECTOR, handleSidebarNavKeys } from '../src/shell/sidebar-keyboard.js'

function press(target: Element, opts: { key: string; altKey?: boolean; ctrlKey?: boolean; isComposing?: boolean; defaultPrevented?: boolean }) {
  const native = new KeyboardEvent('keydown', { key: opts.key, bubbles: true, cancelable: true, altKey: opts.altKey ?? false, ctrlKey: opts.ctrlKey ?? false })
  Object.defineProperty(native, 'isComposing', { value: opts.isComposing ?? false })
  if (opts.defaultPrevented) native.preventDefault()
  const event = {
    key: native.key, altKey: native.altKey, ctrlKey: native.ctrlKey, metaKey: false, shiftKey: false,
    nativeEvent: native, target, currentTarget: target, defaultPrevented: native.defaultPrevented,
    preventDefault: () => native.preventDefault(),
  } as unknown as Parameters<typeof handleSidebarNavKeys>[0]
  return { handled: handleSidebarNavKeys(event), defaultPrevented: native.defaultPrevented }
}

function withHtml(html: string, fn: (root: HTMLElement) => void): void {
  const root = document.createElement('div')
  root.innerHTML = html
  document.body.appendChild(root)
  try { fn(root) } finally { root.remove() }
}

test('sidebar-keyboard: ArrowRight/Left row actions, split toggle, header collapse/expand, guards, and roving order', () => {
  withHtml(`
    <section>
      <div class="sidebar-overview-section-head">
        <button type="button" class="sidebar-overview-section-toggle" aria-expanded="true"><span>空闲</span><span class="sidebar-overview-section-count">2</span></button>
      </div>
      <div class="sidebar-overview-list">
        <div class="nav-item sidebar-overview-item">
          <button type="button" class="nav-item-main nav-open">工作</button>
          <span class="nav-item-meta"><span class="nav-item-row-actions"><button type="button" class="btn">会话 #7 会话操作</button></span></span>
        </div>
        <div class="nav-item nav-item-sub sidebar-overview-descendant"><button type="button" class="nav-item-main nav-open">child</button></div>
        <div class="nav-item">
          <button type="button" class="nav-item-main nav-open">视图</button>
          <span class="nav-item-meta"><span class="sidebar-split-action"><button type="button" class="btn">分屏</button></span></span>
        </div>
      </div>
    </section>
  `, (root) => {
    const toggle = root.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')!
    const [main, , other] = [...root.querySelectorAll<HTMLButtonElement>('.nav-open')] as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement]
    const trigger = root.querySelector<HTMLButtonElement>('.nav-item-row-actions button')!
    const split = root.querySelector<HTMLButtonElement>('.sidebar-split-action button')!
    const toggles: boolean[] = []
    toggle.addEventListener('click', () => {
      const exp = toggle.getAttribute('aria-expanded') === 'true'
      toggles.push(exp)
      toggle.setAttribute('aria-expanded', exp ? 'false' : 'true')
    })

    main.focus()
    const right = press(main, { key: 'ArrowRight' })
    assert.ok(right.handled && right.defaultPrevented && document.activeElement === trigger)
    assert.ok(press(trigger, { key: 'ArrowLeft' }).handled && document.activeElement === main)
    assert.ok(!press(main, { key: 'ArrowLeft' }).handled && !press(trigger, { key: 'ArrowRight' }).handled)

    assert.ok(press(other, { key: 'ArrowRight' }).handled && document.activeElement === split)
    assert.ok(press(split, { key: 'ArrowLeft' }).handled && document.activeElement === other)

    assert.ok(press(toggle, { key: 'ArrowLeft' }).handled && !press(toggle, { key: 'ArrowLeft' }).handled)
    assert.ok(press(toggle, { key: 'ArrowRight' }).handled && !press(toggle, { key: 'ArrowRight' }).handled && toggles.length === 2)

    main.focus()
    for (const opts of [
      { key: 'ArrowRight', altKey: true }, { key: 'ArrowRight', ctrlKey: true },
      { key: 'ArrowRight', isComposing: true }, { key: 'ArrowRight', defaultPrevented: true }, { key: 'Enter' },
    ]) assert.equal(press(main, opts).handled, false)
    assert.ok(document.activeElement === main)

    assert.deepEqual([...root.querySelectorAll(SIDEBAR_WORKING_SET_ROVING_SELECTOR)].map((el) => el.textContent?.trim()), ['空闲2', '工作', 'child', '视图'])
  })
})

test('sidebar-keyboard: traverses profile +, descendant-expand pill, group batch check, and never hijacks rename inputs', () => {
  withHtml(`
    <section>
      <div class="sidebar-overview-section-head">
        <button type="button" class="sidebar-overview-section-toggle" aria-expanded="true">Coder</button>
        <button type="button" class="sidebar-section-new-topic-btn" tabindex="-1">+</button>
      </div>
      <div class="sidebar-overview-list">
        <div class="nav-item sidebar-overview-item">
          <button type="button" class="nav-item-main nav-open">Root Topic</button>
          <span class="nav-item-meta"><span class="nav-item-row-actions"><button type="button" tabindex="-1">...</button></span></span>
          <div class="sidebar-overview-meta"><button type="button" class="sidebar-overview-desc-toggle" tabindex="-1">2</button></div>
        </div>
      </div>
    </section>
  `, (root) => {
    const toggle = root.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')!
    const plusBtn = root.querySelector<HTMLButtonElement>('.sidebar-section-new-topic-btn')!
    const main = root.querySelector<HTMLButtonElement>('.nav-open')!
    const menuBtn = root.querySelector<HTMLButtonElement>('.nav-item-row-actions button')!
    const descBtn = root.querySelector<HTMLButtonElement>('.sidebar-overview-desc-toggle')!

    toggle.focus()
    assert.ok(press(toggle, { key: 'ArrowRight' }).handled && document.activeElement === plusBtn)
    assert.ok(press(plusBtn, { key: 'ArrowLeft' }).handled && document.activeElement === toggle)
    main.focus()
    assert.ok(press(main, { key: 'ArrowRight' }).handled && document.activeElement === menuBtn)
    assert.ok(press(menuBtn, { key: 'ArrowRight' }).handled && document.activeElement === descBtn)
    assert.ok(press(descBtn, { key: 'ArrowLeft' }).handled && document.activeElement === menuBtn)
    assert.ok(press(menuBtn, { key: 'ArrowLeft' }).handled && document.activeElement === main)
  })

  withHtml(`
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
  `, (root) => {
    const toggle = root.querySelector<HTMLButtonElement>('.sidebar-overview-section-toggle')!
    const batchCheck = root.querySelector<HTMLButtonElement>('.sidebar-group-batch-check')!
    const input = root.querySelector<HTMLInputElement>('.sidebar-rename-input')!
    toggle.focus()
    assert.ok(press(toggle, { key: 'ArrowRight' }).handled && document.activeElement === batchCheck)
    assert.ok(press(batchCheck, { key: 'ArrowLeft' }).handled && document.activeElement === toggle)
    input.focus()
    assert.ok(!press(input, { key: 'ArrowLeft' }).handled && !press(input, { key: 'ArrowRight' }).handled && document.activeElement === input)
  })
})
