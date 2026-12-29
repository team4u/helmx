import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import {
  Badge, DropdownMenuItem, TabStrip, activateTab, closeAllClosableTabs, closeOtherTabs, closeTab,
  closeTabsToRight, computeKeptAliveKeys, openTab, pinTab, pruneTabs, reorderTab, updateTabMeta,
  type TabStripItem, type TabStripState, type TabSwitcherSection,
} from '../src/index.js'
import {
  computeAutoScrollStep, computeTabReorderGeometry, computeTabReorderOffsetX, type TabReorderSnapshotItem,
} from '../src/primitives/use-tab-strip-reorder.js'
import {
  q, qa, noNestedBtns,
  actClick, actEvent, actKey, actPointer, actRender, actType,
  assertExcludesAll, assertIncludesAll, flushMacrotask, makeRect, resetHappyDom, stubResizeObserver, withMountedRoot,
} from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

const keys = (s: TabStripState) => s.tabs.map((t) => t.key)
const itemEl = (r: ParentNode, k: string) => q<HTMLDivElement>(r, `.helmx-tab-strip-item[data-tab-key="${k}"]`)!
const tabBtn = (r: ParentNode, k: string) => q<HTMLButtonElement>(r, `[role="tab"][data-tab-key="${k}"]`)!
const settleMenu = () => flushMacrotask(0)
const openMenu = (btn: Element | null) => actPointer(btn, 'pointerdown', { button: 0 })
const menuItems = () => qa(document.body, '[role="menuitem"]')
const menuLabels = () => menuItems().map((el) => el.textContent?.trim())
const ctxEv = (init: MouseEventInit) => new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true, ...init })
const ptrEv = (type: string, init: PointerEventInit) => new PointerEvent(type, { bubbles: true, ...init })
const logHandlers = (ev: string[]) => ({
  onActivate: (k: string) => ev.push(`activate:${k}`), onPin: (k: string) => ev.push(`pin:${k}`),
  onClose: (k: string) => ev.push(`close:${k}`), onCloseOthers: (k: string) => ev.push(`closeOthers:${k}`),
  onCloseToRight: (k: string) => ev.push(`closeToRight:${k}`), onCloseAll: () => ev.push('closeAll'),
})

function stubTabRects(host: HTMLElement, rects: Record<string, [number, number]>, opts?: { listWidth?: number; top?: number; height?: number; alsoButtons?: boolean }): HTMLDivElement {
  const listEl = q<HTMLDivElement>(host, '.helmx-tab-strip-list')!
  const { listWidth = 400, top = 0, height = 40, alsoButtons = false } = opts ?? {}
  listEl.getBoundingClientRect = () => makeRect(listWidth, height)
  for (const [k, [left, width]] of Object.entries(rects)) {
    const el = itemEl(host, k)
    const rect = () => makeRect({ left: left - listEl.scrollLeft, top, width, height })
    el.getBoundingClientRect = rect
    if (alsoButtons) q<HTMLButtonElement>(el, 'button[role="tab"]')!.getBoundingClientRect = rect
  }
  return listEl
}

const dispatchDrag = (
  target: EventTarget, id: number, moves: Array<[number, number]>,
  opts: { down: [number, number]; pointerType?: string; up?: [number, number] | false; clickAfter?: HTMLElement },
) => actRender(() => {
  const pt = opts.pointerType ?? 'mouse'
  target.dispatchEvent(ptrEv('pointerdown', { button: 0, pointerId: id, pointerType: pt, clientX: opts.down[0], clientY: opts.down[1] }))
  for (const [clientX, clientY] of moves) window.dispatchEvent(ptrEv('pointermove', { pointerId: id, pointerType: pt, clientX, clientY }))
  if (opts.up) window.dispatchEvent(ptrEv('pointerup', { pointerId: id, pointerType: pt, clientX: opts.up[0], clientY: opts.up[1] }))
  opts.clickAfter?.click()
})

test('TabStrip and tab-strip-model helpers are registered in UI_SHARED_EXPORTS', () => {
  const shared = UI_SHARED_EXPORTS as readonly string[]
  for (const sym of ['TabStrip', 'openTab', 'pinTab', 'activateTab', 'reorderTab', 'closeTab', 'closeOtherTabs', 'closeTabsToRight', 'closeAllClosableTabs', 'pruneTabs', 'updateTabMeta', 'computeKeptAliveKeys']) {
    assert.ok(shared.includes(sym), `missing ${sym}`)
  }
})

test('tab-strip-model: openTab preview replacement, dirty promotion, fixed boundary, and subtitle', () => {
  const init: TabStripState = { tabs: [{ key: 'recent', label: 'Recent', fixed: true }, { key: 'inbox', label: 'Inbox', fixed: true }], activeKey: 'recent', mru: [] }
  const s1 = openTab(init, { key: 'a', label: 'Note A', icon: 'file-text' }, { mode: 'preview' })
  assert.deepEqual(s1.tabs.map((t) => [t.key, Boolean(t.fixed), Boolean(t.preview)]), [['recent', true, false], ['inbox', true, false], ['a', false, true]])
  assert.deepEqual([s1.activeKey, s1.mru], ['a', ['a']])

  const s2 = openTab(s1, { key: 'b', label: 'Note B' }, { mode: 'preview' })
  assert.deepEqual([s2.tabs.map((t) => [t.key, Boolean(t.preview)]), s2.activeKey, s2.mru], [[['recent', false], ['inbox', false], ['b', true]], 'b', ['b']])

  const s3 = openTab(s2, { key: 'c', label: 'Note C' }, { mode: 'pinned' })
  assert.deepEqual([s3.tabs.map((t) => [t.key, Boolean(t.preview)]), s3.activeKey, s3.mru], [[['recent', false], ['inbox', false], ['b', true], ['c', false]], 'c', ['c', 'b']])

  const cTab = openTab(s3, { key: 'c', label: 'Note C (updated)', statusTone: 'done' }, { mode: 'preview' }).tabs.find((t) => t.key === 'c')!
  assert.deepEqual([cTab.preview, cTab.label, cTab.statusTone], [false, 'Note C (updated)', 'done'])

  const s4 = openTab(s3, { key: 'b', label: 'Note B' }, { mode: 'pinned' })
  assert.deepEqual([s4.tabs.find((t) => t.key === 'b')?.preview, s4.activeKey, s4.mru], [false, 'b', ['b', 'c']])

  const dirtyPrev: TabStripState = { tabs: [{ key: 'recent', label: 'Recent', fixed: true }, { key: 'draft', label: 'Draft', preview: true, dirty: true }, { key: 'c', label: 'Note C', preview: false }], activeKey: 'draft', mru: ['draft', 'c'] }
  const s5 = openTab(dirtyPrev, { key: 'd', label: 'Note D' }, { mode: 'preview' })
  assert.deepEqual([s5.tabs.map((t) => [t.key, Boolean(t.preview), Boolean(t.dirty)]), s5.activeKey, s5.mru], [[['recent', false, false], ['draft', false, true], ['d', true, false], ['c', false, false]], 'd', ['d', 'draft', 'c']])
  assert.deepEqual(keys(openTab(s5, { key: 'e', label: 'Note E' }, { mode: 'pinned', insertAfterActive: false })), ['recent', 'draft', 'd', 'c', 'e'])

  const parallel = openTab(s3, { key: 'other', label: 'Directory' }, { mode: 'preview', replaceKey: null })
  assert.deepEqual(parallel.tabs.filter(tab => tab.preview).map(tab => tab.key), ['b', 'other'])
  const renamed = openTab(parallel, { key: 'new', label: 'New' }, { replaceKey: 'b' })
  assert.deepEqual(keys(renamed), ['recent', 'inbox', 'new', 'c', 'other'])
  const merged = openTab(renamed, { key: 'c', label: 'C' }, { mode: 'preview', replaceKey: 'new' })
  assert.deepEqual(keys(merged), ['recent', 'inbox', 'c', 'other'])
  assert.equal(merged.tabs[2]?.preview, false)
  assert.deepEqual(merged.mru, ['c', 'other'])
  const sub1 = openTab({ tabs: [], activeKey: '', mru: [] }, { key: 'doc-1', label: 'Spec', subtitle: 'docs/spec.md' })
  const sub2 = updateTabMeta(sub1, 'doc-1', { subtitle: 'docs/spec-v2.md' })
  const sub3 = updateTabMeta(sub2, 'doc-1', { subtitle: undefined })
  assert.deepEqual([sub1.tabs[0]?.subtitle, sub2.tabs[0]?.subtitle, sub3.tabs[0]?.subtitle], ['docs/spec.md', 'docs/spec-v2.md', undefined])
  assert.equal(updateTabMeta(sub3, 'doc-1', { subtitle: undefined }), sub3)
})

test('tab-strip-model: pinTab, activateTab, closeTab reconciliation, batch close, and pruneTabs', () => {
  const base: TabStripState = {
    tabs: [{ key: 'recent', label: 'Recent', fixed: true }, { key: 'a', label: 'A', preview: true }, { key: 'b', label: 'B', dirty: true }, { key: 'c', label: 'C' }, { key: 'd', label: 'D' }],
    activeKey: 'c', mru: ['c', 'b', 'a', 'd'],
  }
  const pinned = pinTab(base, 'a')
  assert.ok(pinned.tabs.find((t) => t.key === 'a')?.preview === false && pinTab(pinned, 'a') === pinned && pinTab(pinned, 'missing') === pinned)

  const actD = activateTab(pinned, 'd')
  assert.deepEqual([actD.activeKey, actD.mru, activateTab(actD, 'missing') === actD], ['d', ['d', 'c', 'b', 'a'], true])
  const actFixed = activateTab(actD, 'recent')
  assert.deepEqual([actFixed.activeKey, actFixed.mru], ['recent', ['d', 'c', 'b', 'a']])

  assert.ok(closeTab(pinned, 'recent') === pinned && closeTab(pinned, 'missing') === pinned)
  const closedMid = closeTab(pinned, 'c'), closedRight = closeTab(closedMid, 'd'), closedInact = closeTab(closedRight, 'a')
  assert.deepEqual([closedMid.activeKey, keys(closedMid), closedMid.mru[0]], ['d', ['recent', 'a', 'b', 'd'], 'd'])
  assert.deepEqual([closedRight.activeKey, keys(closedRight), closedInact.activeKey, keys(closedInact)], ['b', ['recent', 'a', 'b'], 'b', ['recent', 'b']])

  for (const [st, expK, expA] of [
    [closeOtherTabs(pinned, 'a'), ['recent', 'a', 'b'], 'a'], [closeOtherTabs(pinned, 'a', { skipDirty: false }), ['recent', 'a'], 'a'],
    [closeTabsToRight(pinned, 'a'), ['recent', 'a', 'b'], 'a'], [closeTabsToRight(pinned, 'a', { skipDirty: false }), ['recent', 'a'], 'a'],
    [closeAllClosableTabs(pinned), ['recent', 'b'], 'b'], [closeAllClosableTabs(pinned, { skipDirty: false }), ['recent'], 'recent'],
    [pruneTabs(pinned, new Set(['a', 'd'])), ['recent', 'a', 'b', 'd'], 'd'], [pruneTabs(pinned, new Set(['a']), { keepDirty: false }), ['recent', 'a'], 'a'],
  ] as const) assert.deepEqual([keys(st), st.activeKey], [expK, expA])
})

test('tab-strip-model: updateTabMeta auto-promotes dirty preview and computeKeptAliveKeys bounds clean MRU', () => {
  const init: TabStripState = {
    tabs: [{ key: 'recent', label: 'Recent', fixed: true }, { key: 'a', label: 'Draft', preview: true, statusTone: 'working', statusLabel: 'Running' }, { key: 'b', label: 'Clean 1' }, { key: 'c', label: 'Clean 2' }, { key: 'd', label: 'Clean 3' }, { key: 'e', label: 'Protected' }],
    activeKey: 'b', mru: ['b', 'c', 'd', 'e', 'a'],
  }
  const dirtied = updateTabMeta(init, 'a', { dirty: true, label: 'Draft *' })
  const tabA = dirtied.tabs.find((t) => t.key === 'a')!
  assert.ok(tabA.dirty === true && tabA.preview === false && tabA.label === 'Draft *')
  const cleared = updateTabMeta(dirtied, 'a', { statusTone: undefined, statusLabel: undefined })
  const clearedA = cleared.tabs.find((t) => t.key === 'a')!
  assert.ok(clearedA.statusTone === undefined && clearedA.statusLabel === undefined && updateTabMeta(cleared, 'a', { statusTone: undefined }) === cleared)
  assert.deepEqual([...computeKeptAliveKeys(cleared, { protectedKeys: new Set(['e', 'already-closed']), cleanMruLimit: 1 })].sort(), ['a', 'b', 'c', 'e', 'recent'])
  assert.deepEqual([...computeKeptAliveKeys(cleared, { protectedKeys: new Set(['e']), cleanMruLimit: 0 })].sort(), ['a', 'b', 'e', 'recent'])
})

test('TabStrip SSR renderToString renders workspace and panel variants cleanly', () => {
  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', icon: 'clock', fixed: true },
    { key: 'n1', label: 'Architecture', icon: 'file-text', preview: true, statusTone: 'background', statusLabel: 'Background running' },
    { key: 'n2', label: 'Sprint Plan', icon: 'message-square', dirty: true, statusTone: 'working', statusLabel: 'Running' },
    { key: 'n3', label: 'Draft Notes', icon: 'file-text', dirty: true },
  ]
  const wsHtml = renderToString(
    <TabStrip items={items} activeKey="n2" variant="workspace" ariaLabel="Workspace tabs" onActivate={() => {}} onClose={() => {}} afterList={<button type="button" className="test-after-list">+</button>} trailing={<span className="test-trailing">end</span>} />,
  )
  assertIncludesAll(wsHtml, [
    'helmx-tab-strip-workspace', 'role="tablist"', 'aria-label="Workspace tabs"', 'aria-selected="true"', 'is-preview', 'has-indicator',
    'helmx-tab-strip-dirty', 'helmx-status-light-sm', 'helmx-status-light-background', 'status-dot-background', 'title="Background running"',
    'helmx-status-light-working', 'status-dot-working', 'title="Running"', 'helmx-tab-strip-after-list', 'helmx-tab-strip-trailing',
  ])
  assertExcludesAll(wsHtml, ['helmx-sr-only', 'Close Recent'])

  const host = Object.assign(document.createElement('div'), { innerHTML: wsHtml })
  const root = q(host, '.helmx-tab-strip-workspace')!
  const idx = (el: Element, cls: string) => [...el.children].findIndex((c) => c.classList.contains(cls))
  assert.ok(idx(root, 'helmx-tab-strip-list') >= 0 && idx(root, 'helmx-tab-strip-compact') > idx(root, 'helmx-tab-strip-list') && idx(root, 'helmx-tab-strip-after-list') > idx(root, 'helmx-tab-strip-compact') && idx(root, 'helmx-tab-strip-end') > idx(root, 'helmx-tab-strip-after-list'))
  assert.ok(q(root, '[role="tablist"] .test-after-list') === null)
  const n2 = itemEl(host, 'n2')
  assert.ok(q(n2, '.helmx-tab-strip-trigger .helmx-status-light') === null && q(n2, '.helmx-tab-strip-close .helmx-status-light-working') !== null && q(n2, '.helmx-tab-strip-dirty') === null && q(itemEl(host, 'n3'), '.helmx-tab-strip-close .helmx-tab-strip-dirty') !== null)

  const panelHtml = renderToString(<TabStrip items={items} activeKey="recent" variant="panel" ariaLabel="Notes tabs" onActivate={() => {}} />)
  assertIncludesAll(panelHtml, ['helmx-tab-strip-panel', 'data-variant="panel"'])
  host.innerHTML = panelHtml
  const trig = q(itemEl(host, 'n2'), '.helmx-tab-strip-trigger')!
  assert.ok(idx(trig, 'helmx-tab-strip-label') >= 0 && idx(trig, 'helmx-tab-strip-status') > idx(trig, 'helmx-tab-strip-label'))
})

test('TabStrip DOM: zero nested buttons, roving nav, Mod+W ignored, clicks, auto-scroll', async () => {
  const activated: string[] = [], pinned: string[] = [], closed: string[] = [], scrolled: string[] = []
  const items: TabStripItem[] = [{ key: 'recent', label: 'Recent', fixed: true }, { key: 'preview-1', label: 'Preview Note', preview: true }, { key: 'dirty-1', label: 'Editing Note', dirty: true, statusTone: 'blocked' }]
  const p0 = Object.getPrototypeOf(document.createElement('div')) as { scrollIntoView?: unknown }
  const protos = [p0, Object.getPrototypeOf(p0), Object.getPrototypeOf(Object.getPrototypeOf(p0))] as Array<{ scrollIntoView?: unknown }>
  const saved = protos.map((p) => ({ p, had: Object.hasOwn(p, 'scrollIntoView'), val: p.scrollIntoView }))
  p0.scrollIntoView = function (this: Element) { const k = this.getAttribute('data-tab-key'); if (k) scrolled.push(k) }
  const stripEl = (activeKey: string) => <TabStrip items={items} activeKey={activeKey} variant="workspace" ariaLabel="Open workspace tabs" onActivate={(k) => activated.push(k)} onPin={(k) => pinned.push(k)} onClose={(k) => closed.push(k)} />
  try {
    await withMountedRoot(stripEl('preview-1'), async ({ host, rerender }) => {
      assert.ok(qa(host, 'button').length >= 5); noNestedBtns(host)
      assert.deepEqual(scrolled, ['preview-1'])
      const tabs = qa<HTMLButtonElement>(host, '[role="tab"]')
      assert.deepEqual([tabs.length, tabs.map((b) => b.tabIndex), tabs[1]!.getAttribute('aria-selected')], [3, [-1, 0, -1], 'true'])

      await actRender(() => tabs[1]!.focus())
      await actKey(tabs[1]!, 'ArrowRight')
      assert.ok(document.activeElement === tabs[2] && tabs[2]!.tabIndex === 0 && tabs[1]!.tabIndex === -1)
      for (const [from, key, to] of [[2, 'ArrowRight', 0], [0, 'ArrowLeft', 2], [2, 'Home', 0], [0, 'End', 2]] as const) {
        await actKey(tabs[from]!, key); assert.ok(document.activeElement === tabs[to])
      }
      const evs = [await actKey(tabs[2]!, 'w', { ctrlKey: true }), await actKey(tabs[2]!, 'w', { metaKey: true }), await actKey(tabs[2]!, 'ArrowLeft', { altKey: true })]
      assert.ok(evs.every((e) => !e.defaultPrevented) && closed.length === 0)

      await actRender(() => { tabs[0]!.click(); for (const t of tabs) t.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
      assert.deepEqual([activated, pinned], [['recent'], ['preview-1']])
      const closePrev = q<HTMLButtonElement>(host, 'button[aria-label="Close Preview Note"]')!
      assert.ok(closePrev !== null && q(host, 'button[aria-label="Close Recent"]') === null)
      await actClick(closePrev)
      assert.deepEqual([closed, activated], [['preview-1'], ['recent']])
      await actEvent(tabs[2]!, new MouseEvent('click', { bubbles: true, ctrlKey: true }))
      await actEvent(tabs[1]!, new MouseEvent('click', { bubbles: true, metaKey: true }))
      assert.deepEqual(activated, ['recent', 'dirty-1', 'preview-1'])

      const midDown = new MouseEvent('mousedown', { button: 1, bubbles: true, cancelable: true })
      await actRender(() => {
        itemEl(host, 'dirty-1').dispatchEvent(midDown)
        itemEl(host, 'dirty-1').dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }))
        itemEl(host, 'recent').dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }))
      })
      assert.ok(midDown.defaultPrevented && closed.join(',') === 'preview-1,dirty-1')

      scrolled.length = 0
      await rerender(stripEl('dirty-1'))
      assert.deepEqual(scrolled, ['dirty-1'])
      for (const p of protos) p.scrollIntoView = undefined
      await rerender(stripEl('recent'))
      assert.deepEqual(scrolled, ['dirty-1'])
    })
  } finally { for (const { p, had, val } of saved) { if (had) p.scrollIntoView = val; else delete p.scrollIntoView } }
})

test('non-collapsing strip reveals the active tab after resize and respects manual scroll', async () => {
  const ro = stubResizeObserver()
  const items = [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }]
  try {
    await withMountedRoot(<TabStrip collapse="never" items={items} activeKey="b" ariaLabel="Docs" onActivate={() => {}} />, async ({ host }) => {
      const list = q(host, '[role="tablist"]')!
      Object.defineProperties(list, { clientWidth: { value: 100 }, scrollWidth: { value: 176 } })
      let reveals = 0
      itemEl(host, 'b').scrollIntoView = () => { reveals++ }
      await actRender(() => ro.trigger(100, 36))
      assert.equal(reveals, 1)
      await actEvent(list, new Event('scroll'))
      assert.equal(reveals, 1)
    })
  } finally { ro.restore() }
})

test('TabStrip DOM: per-tab contextmenu, active-tab "..." actions menu, overflow popover labels', async () => {
  const events: string[] = []
  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', fixed: true }, { key: 't1', label: 'Alpha', preview: true },
    { key: 't2', label: 'Beta', dirty: true, statusTone: 'done', statusLabel: 'Completed' }, { key: 't3', label: 'Gamma', dirty: true },
  ]
  const origCW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
  const origSW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollWidth')
  Object.defineProperties(HTMLElement.prototype, { clientWidth: { configurable: true, get: () => 200 }, scrollWidth: { configurable: true, get: () => 480 } })
  const labels = { close: '关闭', closeOthers: '关闭其他', closeToRight: '关闭右侧', closeAll: '全部关闭', pin: '固定页签', allTabs: '全部已打开页签', openTabsCount: (n: number) => `共 ${n} 个页签`, tabActions: '页签操作' }
  const stripEl = (activeKey: string) => <TabStrip items={items} activeKey={activeKey} variant="panel" ariaLabel="Notes tabs" labels={labels} {...logHandlers(events)} />
  try {
    await withMountedRoot(stripEl('t1'), async ({ host, rerender }) => {
      const root = q(host, '.helmx-tab-strip')!
      assert.deepEqual([root.getAttribute('data-overflowing'), root.getAttribute('data-multi-tabs')], ['true', 'true'])

      const t1 = itemEl(host, 't1'), t1Btn = q<HTMLButtonElement>(t1, 'button[role="tab"]')!
      const shiftCtx = ctxEv({ clientX: 120, clientY: 20, shiftKey: true })
      await actEvent(t1, shiftCtx)
      assert.ok(!shiftCtx.defaultPrevented && qa(document.body, '[role="menu"]').length === 0)

      const ctx = ctxEv({ clientX: 120, clientY: 20 })
      await actEvent(t1, ctx)
      assert.ok(ctx.defaultPrevented && t1.getAttribute('data-context-menu-open') === 'true')
      assert.deepEqual(menuLabels(), ['固定页签', '关闭', '关闭其他', '关闭右侧', '全部关闭'])
      await actKey(q(document.body, '[role="menu"]')!, 'Escape'); await settleMenu()
      assert.ok(t1.getAttribute('data-context-menu-open') === null && document.activeElement === t1Btn)

      const menuBtn = q<HTMLButtonElement>(host, '.helmx-tab-strip-menu-btn')!
      assert.deepEqual([menuBtn.getAttribute('aria-haspopup'), menuBtn.getAttribute('aria-label')], ['menu', '页签操作'])
      await openMenu(menuBtn)
      assert.deepEqual(menuLabels(), ['固定页签', '关闭', '关闭其他', '关闭右侧', '全部关闭'])
      await actClick(menuItems()[0]); await settleMenu()
      assert.deepEqual(events, ['pin:t1'])

      await rerender(stripEl('recent'))
      await openMenu(q(host, '.helmx-tab-strip-menu-btn'))
      assert.deepEqual(menuLabels(), ['关闭其他', '关闭右侧', '全部关闭'])
      await actClick(menuItems()[1]); await settleMenu()
      assert.deepEqual(events, ['pin:t1', 'closeToRight:recent'])

      const ovBtn = q<HTMLButtonElement>(host, '.helmx-tab-strip-overflow-btn')!
      assert.equal(ovBtn.getAttribute('aria-label'), '全部已打开页签')
      await actClick(ovBtn)
      const pop = q(document.body, '.helmx-tab-strip-popover')!
      assert.ok(pop.textContent?.includes('共 4 个页签') && q(pop, '.helmx-tab-strip-popover-leading .helmx-status-light') === null && q(pop, '.popover-item-trailing .helmx-status-light-done .status-dot-done') && q(pop, '.popover-item-trailing .helmx-tab-strip-dirty'))
      noNestedBtns(pop)
      await actClick(q(pop, 'button[aria-label="关闭 Beta"]'))
      assert.deepEqual(events, ['pin:t1', 'closeToRight:recent', 'close:t2'])
      await actClick(qa<HTMLButtonElement>(pop, '.helmx-tab-strip-popover-item').find((b) => b.textContent?.includes('Gamma')))
      assert.deepEqual(events, ['pin:t1', 'closeToRight:recent', 'close:t2', 'activate:t3'])
      assert.ok(q(document.body, '.helmx-tab-strip-popover') === null)
    })
  } finally {
    for (const [k, d] of [['clientWidth', origCW], ['scrollWidth', origSW]] as const) {
      if (d) Object.defineProperty(HTMLElement.prototype, k, d)
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[k]
    }
  }
})

test('TabStrip DOM: renderMenuItems renders custom items with separator semantics and hides when empty', async () => {
  const events: string[] = []
  const standby: TabStripItem[] = [{ key: 'agent:assistant', label: 'New topic · Assistant', fixed: true }]
  await withMountedRoot(
    <TabStrip items={standby} activeKey="agent:assistant" variant="workspace" ariaLabel="Workspace tabs" onActivate={(k) => events.push(`activate:${k}`)} onCloseOthers={(k) => events.push(`closeOthers:${k}`)} onCloseToRight={(k) => events.push(`closeToRight:${k}`)} onCloseAll={() => events.push('closeAll')} renderMenuItems={(it, close) => <DropdownMenuItem icon="columns" onSelect={() => { close(); events.push(`split:${it.key}`) }}>Split right</DropdownMenuItem>} />,
    async ({ host, rerender }) => {
      await openMenu(q(host, '.helmx-tab-strip-menu-btn'))
      assert.deepEqual([menuLabels(), qa(document.body, '[role="separator"]').length], [['Split right', 'Close Others', 'Close Tabs to the Right', 'Close All'], 1])
      await actClick(menuItems()[0]); await settleMenu()
      assert.deepEqual([events, menuItems().length], [['split:agent:assistant'], 0])

      const ctx = ctxEv({ clientX: 40, clientY: 20 })
      await actEvent(itemEl(host, 'agent:assistant'), ctx)
      assert.ok(ctx.defaultPrevented)
      assert.deepEqual(menuLabels(), ['Split right', 'Close Others', 'Close Tabs to the Right', 'Close All'])
      await actKey(q(document.body, '[role="menu"]')!, 'Escape'); await settleMenu()

      const multi: TabStripItem[] = [{ key: 'a', label: 'Alpha' }, { key: 'b', label: 'Beta' }]
      const renderSel = (it: TabStripItem, close: () => void) => it.key === 'a' ? <DropdownMenuItem onSelect={() => { close(); events.push(`custom:${it.key}`) }}>Custom Action</DropdownMenuItem> : null
      await rerender(<TabStrip items={multi} activeKey="a" variant="workspace" ariaLabel="Workspace tabs" onActivate={() => {}} renderMenuItems={renderSel} />)
      await openMenu(q(host, '.helmx-tab-strip-menu-btn'))
      assert.deepEqual([menuLabels(), qa(document.body, '[role="separator"]').length], [['Custom Action'], 0])
      await actClick(menuItems()[0]); await settleMenu()
      assert.deepEqual(events, ['split:agent:assistant', 'custom:a'])

      await rerender(<TabStrip items={multi} activeKey="b" variant="workspace" ariaLabel="Workspace tabs" onActivate={() => {}} renderMenuItems={renderSel} />)
      assert.ok(q(host, '.helmx-tab-strip-menu-btn') === null)
    },
  )
})

test('TabStrip leading slot renders before tablist and empty activeKey exposes Close All only', async () => {
  const el = <TabStrip items={[{ key: 'a', label: 'Alpha', fixed: true }, { key: 'b', label: 'Beta' }]} activeKey="a" variant="panel" ariaLabel="Panel tabs" leading={<button type="button" className="test-leading-btn">Back</button>} onActivate={() => {}} />
  const ssr = renderToString(el)
  assert.ok(ssr.indexOf('helmx-tab-strip-leading') >= 0 && ssr.indexOf('helmx-tab-strip-leading') < ssr.indexOf('role="tablist"'))
  await withMountedRoot(el, async ({ host }) => {
    const tablist = q(host, '[role="tablist"]')!
    assert.ok(q(host, '.helmx-tab-strip-leading')!.nextElementSibling === tablist)
    const tabs = qa<HTMLButtonElement>(tablist, '[role="tab"]')
    await actRender(() => tabs[0]!.focus())
    await actKey(tabs[0]!, 'ArrowRight')
    assert.ok(document.activeElement === tabs[1])
  })

  const customCalled: string[] = []
  let closeAllCalls = 0
  await withMountedRoot(
    <TabStrip items={[{ key: 'a', label: 'Alpha' }, { key: 'b', label: 'Beta' }]} activeKey="" variant="panel" ariaLabel="Panel tabs" onActivate={() => {}} onClose={() => {}} onCloseOthers={() => {}} onCloseAll={() => { closeAllCalls += 1 }} renderMenuItems={(it) => { customCalled.push(it.key); return <div>Custom {it.key}</div> }} />,
    async ({ host }) => {
      assert.deepEqual([customCalled, qa(host, '[role="tab"][aria-selected="true"]').length], [[], 0])
      const btn = q<HTMLButtonElement>(host, '.helmx-tab-strip-menu-btn')!
      await actRender(() => { btn.dispatchEvent(ptrEv('pointerdown', { button: 0 })); btn.click() })
      assert.deepEqual(menuLabels(), ['Close All'])
      await actClick(menuItems()[0])
      assert.equal(closeAllCalls, 1)
    },
  )
})

test('TabStrip mobile compact trigger: back button, label/status, count fallback, switcher', async () => {
  const events: string[] = []
  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', icon: 'clock', fixed: true },
    { key: 'n1', label: 'Architecture', icon: 'file-text', preview: true, subtitle: 'docs/arch.md' },
    { key: 'n2', label: 'Sprint Plan', icon: 'message-square', dirty: true, statusTone: 'working', statusLabel: 'Running' },
  ]
  const stripEl = (activeKey: string, extra?: Partial<Parameters<typeof TabStrip>[0]>) => <TabStrip items={items} activeKey={activeKey} variant="panel" ariaLabel="Notes tabs" onActivate={(k) => events.push(`activate:${k}`)} {...extra} />
  await withMountedRoot(stripEl('n2', logHandlers(events)), async ({ host, rerender }) => {
    const compact = q(host, '.helmx-tab-strip-compact')!
    noNestedBtns(compact)
    const back = q<HTMLButtonElement>(compact, '.helmx-tab-strip-compact-back')!, trig = q<HTMLButtonElement>(compact, '.helmx-tab-strip-compact-trigger')!
    assert.deepEqual([back.getAttribute('aria-label'), trig.getAttribute('aria-haspopup'), q(trig, '.helmx-tab-strip-compact-label')?.textContent], ['Recent', 'dialog', 'Sprint Plan'])
    assert.ok(q(trig, '.helmx-tab-strip-dirty') === null && q(trig, '.helmx-status-light-working') !== null && q(trig, '.helmx-tab-strip-overflow-count') === null)
    const ci = (cls: string) => [...trig.children].findIndex((el) => el.classList.contains(cls))
    assert.ok(ci('helmx-tab-strip-compact-label') >= 0 && ci('helmx-tab-strip-status') > ci('helmx-tab-strip-compact-label') && ci('helmx-tab-strip-compact-chevron') > ci('helmx-tab-strip-status'))

    await actClick(back)
    assert.deepEqual(events, ['activate:recent'])
    await actClick(trig)
    const dlg = q(document.body, '.helmx-tab-switcher[role="dialog"]')!
    assert.ok(q(dlg, '.helmx-tab-switcher-footer') === null)
    const more = q<HTMLButtonElement>(dlg, '.helmx-tab-switcher-more-btn')!
    await openMenu(more)
    assert.deepEqual(qa(document.body, '.helmx-tab-switcher-menu [role="menuitem"]').map((e) => e.textContent?.trim()), ['Close Others', 'Close All'])
    await openMenu(more)
    assert.deepEqual(qa(dlg, '.helmx-tab-switcher-row').map((e) => e.getAttribute('data-tab-key')), ['recent', 'n1', 'n2'])
    await actClick(q(dlg, '.helmx-tab-switcher-row[data-tab-key="n1"] .helmx-tab-switcher-item'))
    assert.deepEqual(events, ['activate:recent', 'activate:n1'])
    assert.ok(q(document.body, '.helmx-tab-switcher[role="dialog"]') === null)

    await rerender(stripEl('recent'))
    assert.ok(q(host, '.helmx-tab-strip-compact-back') === null && q(host, '.helmx-tab-strip-compact-label')?.textContent === 'Recent')
    await rerender(stripEl('', { labels: { openTabsCount: (c) => `共 ${c} 个页签` } }))
    assert.equal(q(host, '.helmx-tab-strip-compact-label')?.textContent, '共 3 个页签')
  })
})

test('TabStrip compactSections: extra sections, badges, selection, cross-section nav, search', async () => {
  const activated: string[] = [], selectedPanels: string[] = [], selectedTools: string[] = []
  const items: TabStripItem[] = [{ key: 'tab-1', label: 'Artifacts', icon: 'paperclip' }, { key: 'tab-2', label: '#11 Subagent', icon: 'message-square', subtitle: 'worker' }]
  const compactSections: TabSwitcherSection[] = [
    { label: 'Workbench', items: [{ key: 'panel-changes', label: 'Changes', icon: 'file-diff', title: 'Git workspace diff', subtitle: '3 modified files', trailing: <Badge tone="warn">3</Badge> }, { key: 'panel-tasks', label: 'Tasks', icon: 'git-branch', trailing: <Badge tone="accent">2</Badge> }], onSelect: (k) => selectedPanels.push(k) },
    { label: 'Utilities', items: [{ key: 'util-logs', label: 'Logs', icon: 'terminal', subtitle: 'runtime output' }, { key: 'util-metrics', label: 'Metrics', icon: 'activity' }], onSelect: (k) => selectedTools.push(k) },
  ]
  await withMountedRoot(<TabStrip items={items} activeKey="tab-1" variant="panel" ariaLabel="Right panel tabs" onActivate={(k) => activated.push(k)} compactSections={compactSections} />, async ({ host }) => {
    const trig = q<HTMLButtonElement>(host, '.helmx-tab-strip-compact-trigger')!
    const openDlg = async () => { await actClick(trig); return q(document.body, '.helmx-tab-switcher[role="dialog"]')! }
    const hi = (d: ParentNode, a: string) => q(d, '.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute(a)

    const d1 = await openDlg()
    assert.deepEqual(qa(d1, '.helmx-tab-switcher-section-label').map((e) => e.textContent?.trim()), ['Workbench', 'Utilities'])
    const changes = q(d1, '.helmx-tab-switcher-row[data-section-item-key="panel-changes"]')!
    assert.ok(q(changes, 'svg.lucide-file-diff') !== null && q(changes, '.helmx-tab-switcher-trailing .badge')?.textContent?.trim() === '3' && q(changes, '.helmx-tab-switcher-subtitle')?.textContent?.trim() === '3 modified files')
    noNestedBtns(d1)
    await actClick(q(d1, '.helmx-tab-switcher-row[data-section-item-key="panel-tasks"] .helmx-tab-switcher-item'))
    assert.deepEqual([selectedPanels, activated, q(document.body, '.helmx-tab-switcher[role="dialog"]')], [['panel-tasks'], [], null])

    const d2 = await openDlg(), s2 = q<HTMLInputElement>(d2, '.helmx-tab-switcher-search input')!
    assert.equal(hi(d2, 'data-tab-key'), 'tab-1')
    await actRender(() => s2.focus())
    await actKey(s2, 'ArrowDown'); await actKey(s2, 'ArrowDown')
    assert.equal(hi(d2, 'data-section-item-key'), 'panel-changes')
    await actKey(s2, 'End')
    assert.equal(hi(d2, 'data-section-item-key'), 'util-metrics')
    await actKey(s2, 'Enter')
    assert.deepEqual([selectedTools, q(document.body, '.helmx-tab-switcher[role="dialog"]')], [['util-metrics'], null])

    const d3 = await openDlg(), s3 = q<HTMLInputElement>(d3, '.helmx-tab-switcher-search input')!
    await actType(s3, 'workspace diff')
    assert.deepEqual([qa(d3, '.helmx-tab-switcher-row[data-tab-key]').length, qa(d3, '.helmx-tab-switcher-section-label').map((e) => e.textContent?.trim()), qa(d3, '.helmx-tab-switcher-row[data-section-item-key]').map((e) => e.getAttribute('data-section-item-key')), q(d3, '.empty-state'), hi(d3, 'data-section-item-key')], [0, ['Workbench'], ['panel-changes'], null, 'panel-changes'])
    await actType(s3, 'zzz-no-match')
    assert.ok(qa(d3, '.helmx-tab-switcher-row').length === 0 && qa(d3, '.helmx-tab-switcher-section').length === 0 && q(d3, '.empty-state') !== null)
    await actType(s3, 'runtime output'); await actKey(s3, 'Enter')
    assert.deepEqual(selectedTools, ['util-metrics', 'util-logs'])
  })
})

test('TabStrip dismisses compact dialog, overflow popover, actions menu on nav & visible=false', async () => {
  const items: TabStripItem[] = [{ key: 'a', label: 'Alpha', preview: true }, { key: 'b', label: 'Beta' }, { key: 'c', label: 'Gamma' }]
  const stripEl = (visible = true) => <TabStrip items={items} activeKey="a" variant="panel" visible={visible} ariaLabel="Panel tabs" onActivate={() => {}} onPin={() => {}} onClose={() => {}} onCloseOthers={() => {}} onCloseAll={() => {}} />
  await withMountedRoot(stripEl(true), async ({ host, rerender }) => {
    const surfaces: Array<{ open: () => Promise<unknown>; sel: string; settle?: boolean }> = [
      { open: () => actClick(q(host, '.helmx-tab-strip-compact-trigger')), sel: '.helmx-tab-switcher[role="dialog"]' },
      { open: () => actClick(q(host, '.helmx-tab-strip-overflow-btn')), sel: '.helmx-tab-strip-popover' },
      { open: () => openMenu(q(host, '.helmx-tab-strip-menu-btn')), sel: '[role="menu"]', settle: true },
    ]
    for (const s of surfaces) {
      for (const ev of ['popstate', 'hashchange'] as const) {
        await s.open(); assert.ok(q(document.body, s.sel) !== null)
        await actEvent(window, new Event(ev)); assert.ok(q(document.body, s.sel) === null)
        if (s.settle) await settleMenu()
      }
      await s.open(); assert.ok(q(document.body, s.sel) !== null)
      await rerender(stripEl(false)); assert.ok(q(document.body, s.sel) === null)
      if (s.settle) await settleMenu()
      await rerender(stripEl(true)); assert.ok(q(document.body, s.sel) === null)
    }
  })
})

test('TabStrip overflow Popover group headers and closeShortcut tooltip/menu behavior', async () => {
  const items: TabStripItem[] = [{ key: 'c/1', label: 'Active Chat' }, { key: 'c/2', label: 'Inactive Chat' }, { key: 'n/1', label: 'arch.md' }, { key: 'n/2', label: 'plan.md' }]
  const groups = [{ id: 'conversations', label: 'Conversations', itemKeys: ['c/1', 'c/2'] }, { id: 'notes', label: 'Notes', itemKeys: ['n/1', 'n/2'] }]
  await withMountedRoot(<TabStrip items={items} activeKey="c/1" variant="workspace" ariaLabel="Workspace tabs" overflowGroups={groups} closeShortcut="Alt+W" onActivate={() => {}} onClose={() => {}} onCloseAll={() => {}} />, async ({ host }) => {
    await actClick(q(host, '.helmx-tab-strip-overflow-btn'))
    assert.deepEqual(qa(document.body, '.helmx-tab-strip-popover-group-header .helmx-tab-strip-popover-group-label').map((e) => e.textContent), ['Conversations', 'Notes'])
    await actClick(q(host, '.helmx-tab-strip-overflow-btn')); await settleMenu()

    const c1 = q<HTMLButtonElement>(host, '[data-tab-key="c/1"] .helmx-tab-strip-close')!, c2 = q<HTMLButtonElement>(host, '[data-tab-key="c/2"] .helmx-tab-strip-close')!
    assert.deepEqual([c1.getAttribute('aria-label'), c2.getAttribute('aria-label'), c1.getAttribute('title')], ['Close Active Chat', 'Close Inactive Chat', null])
    await actRender(() => c1.focus())
    assert.equal(q(document.body, '.helmx-tooltip-content')?.textContent, 'Close (Alt+W)')
    await actRender(() => { c1.blur(); c2.focus() })
    assert.equal(q(document.body, '.helmx-tooltip-content')?.textContent, 'Close')

    await openMenu(q(host, '.helmx-tab-strip-menu-btn'))
    const closeItem = menuItems().find((e) => (e.textContent ?? '').includes('Close') && !(e.textContent ?? '').includes('All'))!
    assert.equal(q(closeItem, '.helmx-kbd')?.textContent, 'Alt+W')
  })
})

test('tab-strip-model: reorderTab & reorder geometry conserve pixel space and guard boundaries', () => {
  const init: TabStripState = { tabs: [{ key: 'fixed-1', label: 'Fixed 1', fixed: true }, { key: 'a', label: 'A', preview: false }, { key: 'b', label: 'B', preview: true }, { key: 'c', label: 'C', preview: false }], activeKey: 'a', mru: ['a', 'c', 'b'] }
  const s1 = reorderTab(init, 'b', 3), s2 = reorderTab(s1, 'b', 0), s3 = reorderTab(s2, 'b', 99)
  assert.deepEqual([keys(s1), s1.tabs[3]?.preview, s1.activeKey, s1.mru], [['fixed-1', 'a', 'c', 'b'], true, 'a', ['a', 'c', 'b']])
  assert.deepEqual([keys(s2), s2.tabs[1]?.preview, keys(s3)], [['fixed-1', 'b', 'a', 'c'], true, ['fixed-1', 'a', 'c', 'b']])
  for (const [k, i] of [['fixed-1', 2], ['missing', 2], ['a', 1], ['a', Number.NaN], ['a', Number.POSITIVE_INFINITY]] as const) assert.equal(reorderTab(s3, k, i), s3)

  const movable: TabReorderSnapshotItem[] = [{ key: 'a', index: 0, left: 0, width: 80 }, { key: 'b', index: 1, left: 82, width: 200 }, { key: 'c', index: 2, left: 284, width: 80 }]
  const bCross = computeTabReorderGeometry(movable, 1, -43), aEnd = computeTabReorderGeometry(movable, 0, 400)
  assert.deepEqual([computeTabReorderGeometry(movable, 1, -40).targetIndex, bCross.targetIndex, bCross.shift, computeTabReorderOffsetX({ fromKey: 'b', fromIndex: 1, targetIndex: 0, dx: bCross.dx, shift: bCross.shift }, 0)], [1, 0, 202, 202])
  assert.deepEqual([computeTabReorderGeometry(movable, 0, 100).targetIndex, computeTabReorderGeometry(movable, 0, 103).targetIndex, aEnd.dx, aEnd.targetIndex, aEnd.shift], [0, 1, 284, 2, 82])
  for (const i of [1, 2]) assert.equal(computeTabReorderOffsetX({ fromKey: 'a', fromIndex: 0, targetIndex: 2, dx: aEnd.dx, shift: aEnd.shift }, i), -82)
  assert.ok(computeAutoScrollStep(10, 0, 300, 50, 200) < 0 && computeAutoScrollStep(290, 0, 300, 50, 200) > 0)
  for (const [x, sl] of [[10, 0], [290, 200], [150, 50]] as const) assert.equal(computeAutoScrollStep(x, 0, 300, sl, 200), 0)
})

test('TabStrip pointer reorder: drag with scrollLeft, click suppress, guards, Escape, live updates', async () => {
  const activated: string[] = [], reordered: Array<[string, number]> = [], closed: string[] = []
  const base: TabStripItem[] = [{ key: 'fixed', label: 'Fixed', fixed: true }, { key: 't1', label: 'Tab 1' }, { key: 't2', label: 'Tab 2' }, { key: 't3', label: 'Tab 3' }]
  const stripEl = (items: TabStripItem[], activeKey = 't1') => <TabStrip items={items} activeKey={activeKey} variant="workspace" ariaLabel="Reorderable tabs" onActivate={(k) => activated.push(k)} onReorder={(k, i) => reordered.push([k, i])} onClose={(k) => closed.push(k)} />
  await withMountedRoot(stripEl(base), async ({ host, rerender }) => {
    const listEl = stubTabRects(host, { fixed: [0, 80], t1: [82, 100], t2: [184, 100], t3: [286, 100] })
    const strip = q(host, '.helmx-tab-strip')!, t2 = itemEl(host, 't2'), t2Btn = q<HTMLButtonElement>(t2, '[role="tab"]')!

    await dispatchDrag(t2, 1, [[350, 20]], { down: [200, 20], pointerType: 'touch', up: false })
    assert.equal(strip.getAttribute('data-reordering'), null)
    await actEvent(window, ptrEv('pointerup', { pointerId: 1, pointerType: 'touch', clientX: 350, clientY: 20 }))
    await dispatchDrag(itemEl(host, 'fixed'), 2, [[250, 20]], { down: [40, 20], up: [250, 20] })
    await dispatchDrag(q(t2, '.helmx-tab-strip-close')!, 3, [[360, 20]], { down: [275, 20], up: [360, 20] })
    assert.deepEqual(reordered, [])

    await dispatchDrag(t2, 4, [[260, 20]], { down: [220, 20], up: false })
    assert.deepEqual([strip.getAttribute('data-reordering'), t2.getAttribute('data-dragging')], ['true', 'true'])
    await rerender(stripEl(base.map((it) => (it.key === 't1' ? { ...it, label: 'Tab 1 (working)', statusTone: 'working' as const } : it))))
    assert.equal(strip.getAttribute('data-reordering'), 'true')

    listEl.scrollLeft = 40
    await actRender(() => {
      window.dispatchEvent(ptrEv('pointermove', { pointerId: 4, pointerType: 'mouse', clientX: 270, clientY: 20 }))
      window.dispatchEvent(ptrEv('pointerup', { pointerId: 4, pointerType: 'mouse', clientX: 270, clientY: 20 }))
      t2Btn.click()
    })
    assert.deepEqual([reordered, activated, strip.getAttribute('data-reordering')], [[['t2', 3]], [], null])
    await settleMenu(); await actClick(t2Btn)
    assert.deepEqual(activated, ['t2'])

    listEl.scrollLeft = 0
    await dispatchDrag(t2, 5, [[310, 20]], { down: [220, 20], up: false })
    assert.equal(strip.getAttribute('data-reordering'), 'true')
    await actRender(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      window.dispatchEvent(ptrEv('pointerup', { pointerId: 5, pointerType: 'mouse', clientX: 310, clientY: 20 }))
    })
    assert.deepEqual([strip.getAttribute('data-reordering'), reordered.length], [null, 1])

    await dispatchDrag(t2, 6, [[310, 20]], { down: [220, 20], up: false })
    assert.equal(strip.getAttribute('data-reordering'), 'true')
    await rerender(stripEl(base.filter((it) => it.key !== 't3')))
    assert.deepEqual([strip.getAttribute('data-reordering'), closed.length], [null, 0])
  })
})

test('TabStrip keyboard reorder: Alt+Shift+ArrowLeft/Right reorders non-fixed tabs and keeps focus', async () => {
  let latest: string[] = []
  function Harness() {
    const [st, setSt] = React.useState<TabStripState>({ tabs: [{ key: 'fixed', label: 'Fixed', fixed: true }, { key: 'a', label: 'A' }, { key: 'b', label: 'B' }, { key: 'c', label: 'C' }], activeKey: 'a', mru: ['a', 'b', 'c'] })
    latest = keys(st)
    return <TabStrip items={st.tabs} activeKey={st.activeKey} variant="workspace" ariaLabel="Keyboard reorder tabs" onActivate={() => {}} onReorder={(k, i) => setSt((p) => reorderTab(p, k, i))} />
  }
  await withMountedRoot(<Harness />, async ({ host }) => {
    const b = tabBtn(host, 'b')
    await actRender(() => b.focus()); await actKey(b, 'ArrowRight', { altKey: true, shiftKey: true })
    assert.deepEqual(latest, ['fixed', 'a', 'c', 'b'])
    assert.ok(document.activeElement === tabBtn(host, 'b'))
    const a = tabBtn(host, 'a')
    await actRender(() => a.focus()); await actKey(a, 'ArrowLeft', { altKey: true, shiftKey: true })
    assert.deepEqual(latest, ['fixed', 'a', 'c', 'b'])
  })
})

test('TabStrip click tolerance: sub-threshold drift, slight drift, vertical abort, round-trip', async () => {
  const activated: string[] = [], reordered: Array<[string, number]> = []
  const items: TabStripItem[] = [{ key: 'fixed', label: 'Fixed', fixed: true }, { key: 't1', label: 'Tab 1' }, { key: 't2', label: 'Tab 2' }, { key: 't3', label: 'Tab 3' }]
  await withMountedRoot(<TabStrip items={items} activeKey="t1" variant="workspace" ariaLabel="Click tolerance tabs" onActivate={(k) => activated.push(k)} onReorder={(k, i) => reordered.push([k, i])} />, async ({ host }) => {
    stubTabRects(host, { fixed: [0, 80], t1: [82, 100], t2: [184, 100], t3: [286, 100] })
    const strip = q(host, '.helmx-tab-strip')!, t2 = itemEl(host, 't2'), t2Btn = q<HTMLButtonElement>(t2, '[role="tab"]')!

    await dispatchDrag(t2, 10, [[227, 20]], { down: [220, 20], up: false })
    assert.equal(strip.getAttribute('data-reordering'), null)
    await actRender(() => { window.dispatchEvent(ptrEv('pointerup', { pointerId: 10, pointerType: 'mouse', clientX: 227, clientY: 20 })); t2Btn.click() })
    assert.deepEqual([activated, reordered], [['t2'], []])

    await dispatchDrag(t2, 11, [[232, 20]], { down: [220, 20], up: false })
    assert.equal(strip.getAttribute('data-reordering'), 'true')
    await actEvent(window, ptrEv('pointerup', { pointerId: 11, pointerType: 'mouse', clientX: 232, clientY: 20 }))
    assert.deepEqual([strip.getAttribute('data-reordering'), activated], [null, ['t2', 't2']])

    await settleMenu(); await dispatchDrag(t2, 12, [[232, 20]], { down: [220, 20], up: [232, 20], clickAfter: t2Btn })
    assert.deepEqual(activated, ['t2', 't2', 't2'])
    await settleMenu(); await dispatchDrag(t2, 13, [[232, 20]], { down: [220, 20], up: [232, 90], clickAfter: t2Btn })
    assert.equal(activated.length, 3)
    await settleMenu(); await dispatchDrag(t2, 14, [[290, 20], [225, 20]], { down: [220, 20], up: [225, 20], clickAfter: t2Btn })
    assert.deepEqual([activated.length, reordered], [3, []])
  })
})

test('TabStrip keyboard standard: close tabIndex=-1, Delete/Backspace close, overflow vertical nav', async () => {
  const closed: string[] = []
  await withMountedRoot(<TabStrip items={[{ key: 'home', label: 'Home', fixed: true }, { key: 'a', label: 'Tab A' }, { key: 'b', label: 'Tab B' }]} activeKey="a" ariaLabel="Workspace tabs" onActivate={() => {}} onClose={(k) => closed.push(k)} />, async ({ host }) => {
    const closeBtns = qa<HTMLButtonElement>(host, '.helmx-tab-strip-close')
    assert.ok(closeBtns.length === 2 && closeBtns.every((b) => b.tabIndex === -1))
    const tabs = qa<HTMLButtonElement>(host, '[role="tab"]')
    for (const [i, k] of [[0, 'Delete'], [1, 'Delete'], [2, 'Backspace']] as const) { await actRender(() => tabs[i]!.focus()); await actKey(tabs[i]!, k) }
    assert.deepEqual(closed, ['a', 'b'])

    await actClick(q(host, '.helmx-tab-strip-overflow-btn'))
    const popItems = qa<HTMLButtonElement>(document.body, '.helmx-tab-strip-popover-item')
    assert.equal(popItems.length, 3)
    await actRender(() => popItems[0]!.focus())
    for (const [from, key, to] of [[0, 'ArrowDown', 1], [1, 'ArrowDown', 2], [2, 'ArrowUp', 1]] as const) {
      await actKey(popItems[from]!, key); assert.ok(document.activeElement === popItems[to])
    }
  })
})

test('TabStrip context menu: background hides closeShortcut, (0,0) anchor, focus return, gates', async () => {
  const events: string[] = []
  const items: TabStripItem[] = [{ key: 'fixed', label: 'Fixed', fixed: true }, { key: 't1', label: 'Active Tab' }, { key: 't2', label: 'Background Preview', preview: true }, { key: 't3', label: 'Last Tab' }]
  const rects: Record<string, [number, number]> = { fixed: [0, 80], t1: [82, 110], t2: [194, 130], t3: [326, 110] }
  const stripEl = (ov: Partial<Parameters<typeof TabStrip>[0]> = {}) => (
    <TabStrip items={items} activeKey="t1" variant="workspace" ariaLabel="Workspace tabs" closeShortcut="Alt+W" {...logHandlers(events)} onReorder={(k, i) => events.push(`reorder:${k}:${i}`)} renderMenuItems={(it, close) => <DropdownMenuItem onSelect={() => { close(); events.push(`split:${it.key}`) }}>Split {it.label}</DropdownMenuItem>} {...ov} />
  )
  await withMountedRoot(stripEl(), async ({ host, rerender }) => {
    stubTabRects(host, rects, { listWidth: 480, top: 4, height: 32, alsoButtons: true })
    const t1 = itemEl(host, 't1'), t2 = itemEl(host, 't2'), t2Btn = q<HTMLButtonElement>(t2, 'button[role="tab"]')!

    await actEvent(t2, ctxEv({ clientX: 220, clientY: 18 }))
    assert.deepEqual([t2.getAttribute('data-context-menu-open'), t1.getAttribute('data-context-menu-open')], ['true', null])
    assert.deepEqual(menuLabels(), ['Split Background Preview', 'Keep Open', 'Close', 'Close Others', 'Close Tabs to the Right', 'Close All'])
    assert.ok(q(menuItems().find((e) => e.textContent?.trim() === 'Close')!, '.helmx-kbd') === null)
    await actClick(menuItems()[0]); await settleMenu()
    assert.ok(events.join(',') === 'split:t2' && t2.getAttribute('data-context-menu-open') === null && document.activeElement === t2Btn)

    await actEvent(t1, ctxEv({ clientX: 110, clientY: 18 }))
    const activeClose = menuItems().find((e) => (e.textContent ?? '').includes('Close') && !/Others|Right|All/.test(e.textContent ?? ''))!
    assert.equal(q(activeClose, '.helmx-kbd')?.textContent, 'Alt+W')
    await actKey(q(document.body, '[role="menu"]')!, 'Escape'); await settleMenu()

    await actRender(() => t2Btn.focus())
    await actEvent(t2Btn, ctxEv({ clientX: 0, clientY: 0, button: 0, shiftKey: true }))
    const anchor = q(document.body, '.helmx-context-menu-anchor')!
    assert.deepEqual([anchor.style.getPropertyValue('--helmx-context-x'), anchor.style.getPropertyValue('--helmx-context-y')], ['194px', '36px'])

    await rerender(stripEl({ visible: false })); assert.ok(q(document.body, '[role="menu"]') === null)
    await settleMenu(); await rerender(stripEl({ visible: true }))
    stubTabRects(host, rects, { listWidth: 480, top: 4, height: 32, alsoButtons: true })

    const t2Again = itemEl(host, 't2')
    await dispatchDrag(t2Again, 31, [[260, 18]], { down: [220, 18], up: false })
    assert.equal(q(host, '.helmx-tab-strip')?.getAttribute('data-reordering'), 'true')
    const dragCtx = ctxEv({ clientX: 260, clientY: 18 })
    await actEvent(t2Again, dragCtx)
    assert.ok(!dragCtx.defaultPrevented && q(document.body, '[role="menu"]') === null)
    await actRender(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      window.dispatchEvent(ptrEv('pointerup', { pointerId: 31, pointerType: 'mouse', clientX: 260, clientY: 18 }))
    })

    await rerender(stripEl({ items: [{ key: 'only-fixed', label: 'Only Fixed', fixed: true }], activeKey: 'only-fixed', onPin: undefined, onClose: undefined, onCloseOthers: undefined, onCloseToRight: undefined, onCloseAll: undefined, renderMenuItems: undefined }))
    const emptyCtx = ctxEv({ clientX: 40, clientY: 18 })
    await actEvent(itemEl(host, 'only-fixed'), emptyCtx)
    assert.ok(!emptyCtx.defaultPrevented && q(document.body, '[role="menu"]') === null)
  })
})
