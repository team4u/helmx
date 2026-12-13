import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import {
  Badge,
  DropdownMenuItem,
  TabStrip,
  activateTab,
  closeAllClosableTabs,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  computeKeptAliveKeys,
  openTab,
  pinTab,
  pruneTabs,
  reorderTab,
  updateTabMeta,
  type TabStripItem,
  type TabStripState,
  type TabSwitcherSection,
} from '../src/index.js'
import {
  computeAutoScrollStep,
  computeTabReorderGeometry,
  computeTabReorderOffsetX,
  type TabReorderSnapshotItem,
} from '../src/primitives/use-tab-strip-reorder.js'
import {
  actClick,
  actEvent,
  actKey,
  actRender,
  actType,
  flushMacrotask,
  resetHappyDom,
  withMountedRoot,
} from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

/** Wait one macrotask so Radix FocusScope deferred close-focus settles before opening next menu. */
const settleMenuClose = () => flushMacrotask(0)

const openMenuBtn = (btn: Element | null) =>
  actEvent(btn!, new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))

const menuLabels = () =>
  [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((el) => el.textContent?.trim())

const ctxEvent = (init: MouseEventInit) =>
  new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true, ...init })

const ptrEvent = (type: string, init: PointerEventInit) =>
  new PointerEvent(type, { bubbles: true, ...init })

function stubTabRects(
  host: HTMLElement,
  rects: Record<string, [number, number]>,
  opts?: { listWidth?: number; top?: number; height?: number; alsoButtons?: boolean },
): HTMLDivElement {
  const listEl = host.querySelector<HTMLDivElement>('.helmx-tab-strip-list')!
  const listWidth = opts?.listWidth ?? 400
  const top = opts?.top ?? 0
  const height = opts?.height ?? 40
  listEl.getBoundingClientRect = () =>
    ({
      left: 0,
      right: listWidth,
      top: 0,
      bottom: height,
      width: listWidth,
      height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect
  for (const [key, [left, width]] of Object.entries(rects)) {
    const itemEl = host.querySelector<HTMLDivElement>(`.helmx-tab-strip-item[data-tab-key="${key}"]`)!
    const rect = () =>
      ({
        left: left - listEl.scrollLeft,
        right: left + width - listEl.scrollLeft,
        top,
        bottom: top + height,
        width,
        height,
        x: left - listEl.scrollLeft,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect
    itemEl.getBoundingClientRect = rect
    if (opts?.alsoButtons) {
      itemEl.querySelector<HTMLButtonElement>('button[role="tab"]')!.getBoundingClientRect = rect
    }
  }
  return listEl
}

test('TabStrip and tab-strip-model helpers are registered in UI_SHARED_EXPORTS', () => {
  const shared = UI_SHARED_EXPORTS as readonly string[]
  for (const sym of [
    'TabStrip', 'openTab', 'pinTab', 'activateTab', 'reorderTab', 'closeTab', 'closeOtherTabs',
    'closeTabsToRight', 'closeAllClosableTabs', 'pruneTabs', 'updateTabMeta', 'computeKeptAliveKeys',
  ]) {
    assert.ok(shared.includes(sym), `UI_SHARED_EXPORTS must include ${sym}`)
  }
})

test('tab-strip-model: openTab preview replacement, dirty promotion, fixed boundary, and subtitle', () => {
  const initial: TabStripState = {
    tabs: [
      { key: 'recent', label: 'Recent', fixed: true },
      { key: 'inbox', label: 'Inbox', fixed: true },
    ],
    activeKey: 'recent',
    mru: [],
  }

  const s1 = openTab(initial, { key: 'a', label: 'Note A', icon: 'file-text' }, { mode: 'preview' })
  assert.deepEqual(s1.tabs.map((t) => [t.key, Boolean(t.fixed), Boolean(t.preview)]), [
    ['recent', true, false],
    ['inbox', true, false],
    ['a', false, true],
  ])
  assert.equal(s1.activeKey, 'a')
  assert.deepEqual(s1.mru, ['a'])

  const s2 = openTab(s1, { key: 'b', label: 'Note B' }, { mode: 'preview' })
  assert.deepEqual(s2.tabs.map((t) => [t.key, Boolean(t.preview)]), [
    ['recent', false],
    ['inbox', false],
    ['b', true],
  ])
  assert.equal(s2.activeKey, 'b')
  assert.deepEqual(s2.mru, ['b'])

  const s3 = openTab(s2, { key: 'c', label: 'Note C' }, { mode: 'pinned' })
  assert.deepEqual(s3.tabs.map((t) => [t.key, Boolean(t.preview)]), [
    ['recent', false],
    ['inbox', false],
    ['b', true],
    ['c', false],
  ])
  assert.equal(s3.activeKey, 'c')
  assert.deepEqual(s3.mru, ['c', 'b'])

  const s3b = openTab(s3, { key: 'c', label: 'Note C (updated)', statusTone: 'done' }, { mode: 'preview' })
  assert.equal(s3b.tabs.find((t) => t.key === 'c')?.preview, false)
  assert.equal(s3b.tabs.find((t) => t.key === 'c')?.label, 'Note C (updated)')
  assert.equal(s3b.tabs.find((t) => t.key === 'c')?.statusTone, 'done')

  const s4 = openTab(s3, { key: 'b', label: 'Note B' }, { mode: 'pinned' })
  assert.equal(s4.tabs.find((t) => t.key === 'b')?.preview, false)
  assert.equal(s4.activeKey, 'b')
  assert.deepEqual(s4.mru, ['b', 'c'])

  const dirtyPreview: TabStripState = {
    tabs: [
      { key: 'recent', label: 'Recent', fixed: true },
      { key: 'draft', label: 'Draft', preview: true, dirty: true },
      { key: 'c', label: 'Note C', preview: false },
    ],
    activeKey: 'draft',
    mru: ['draft', 'c'],
  }
  const s5 = openTab(dirtyPreview, { key: 'd', label: 'Note D' }, { mode: 'preview' })
  assert.deepEqual(s5.tabs.map((t) => [t.key, Boolean(t.preview), Boolean(t.dirty)]), [
    ['recent', false, false],
    ['draft', false, true],
    ['d', true, false],
    ['c', false, false],
  ])
  assert.equal(s5.activeKey, 'd')
  assert.deepEqual(s5.mru, ['d', 'draft', 'c'])

  const s6 = openTab(s5, { key: 'e', label: 'Note E' }, { mode: 'pinned', insertAfterActive: false })
  assert.deepEqual(s6.tabs.map((t) => t.key), ['recent', 'draft', 'd', 'c', 'e'])

  // Subtitle preservation & clearing
  const sub1 = openTab({ tabs: [], activeKey: '', mru: [] }, { key: 'doc-1', label: 'Spec', subtitle: 'docs/spec.md' })
  assert.equal(sub1.tabs[0]?.subtitle, 'docs/spec.md')
  const sub2 = updateTabMeta(sub1, 'doc-1', { subtitle: 'docs/spec-v2.md' })
  assert.equal(sub2.tabs[0]?.subtitle, 'docs/spec-v2.md')
  const sub3 = updateTabMeta(sub2, 'doc-1', { subtitle: undefined })
  assert.equal(sub3.tabs[0]?.subtitle, undefined)
  assert.equal(updateTabMeta(sub3, 'doc-1', { subtitle: undefined }), sub3)
})

test('tab-strip-model: pinTab, activateTab, closeTab reconciliation, batch close, and pruneTabs', () => {
  const base: TabStripState = {
    tabs: [
      { key: 'recent', label: 'Recent', fixed: true },
      { key: 'a', label: 'A', preview: true },
      { key: 'b', label: 'B', dirty: true },
      { key: 'c', label: 'C' },
      { key: 'd', label: 'D' },
    ],
    activeKey: 'c',
    mru: ['c', 'b', 'a', 'd'],
  }

  const pinned = pinTab(base, 'a')
  assert.equal(pinned.tabs.find((t) => t.key === 'a')?.preview, false)
  assert.equal(pinTab(pinned, 'a'), pinned)
  assert.equal(pinTab(pinned, 'missing'), pinned)

  const activated = activateTab(pinned, 'd')
  assert.equal(activated.activeKey, 'd')
  assert.deepEqual(activated.mru, ['d', 'c', 'b', 'a'])
  assert.equal(activateTab(activated, 'missing'), activated)
  const activatedFixed = activateTab(activated, 'recent')
  assert.equal(activatedFixed.activeKey, 'recent')
  assert.deepEqual(activatedFixed.mru, ['d', 'c', 'b', 'a'])

  assert.equal(closeTab(pinned, 'recent'), pinned)
  assert.equal(closeTab(pinned, 'missing'), pinned)

  const closedMid = closeTab(pinned, 'c')
  assert.equal(closedMid.activeKey, 'd')
  assert.deepEqual(closedMid.tabs.map((t) => t.key), ['recent', 'a', 'b', 'd'])
  assert.equal(closedMid.mru[0], 'd')

  const closedRight = closeTab(closedMid, 'd')
  assert.equal(closedRight.activeKey, 'b')
  assert.deepEqual(closedRight.tabs.map((t) => t.key), ['recent', 'a', 'b'])

  const closedInactive = closeTab(closedRight, 'a')
  assert.equal(closedInactive.activeKey, 'b')
  assert.deepEqual(closedInactive.tabs.map((t) => t.key), ['recent', 'b'])

  const othersDefault = closeOtherTabs(pinned, 'a')
  assert.deepEqual(othersDefault.tabs.map((t) => t.key), ['recent', 'a', 'b'])
  assert.equal(othersDefault.activeKey, 'a')
  const othersForce = closeOtherTabs(pinned, 'a', { skipDirty: false })
  assert.deepEqual(othersForce.tabs.map((t) => t.key), ['recent', 'a'])
  assert.equal(othersForce.activeKey, 'a')

  const rightDefault = closeTabsToRight(pinned, 'a')
  assert.deepEqual(rightDefault.tabs.map((t) => t.key), ['recent', 'a', 'b'])
  assert.equal(rightDefault.activeKey, 'a')
  assert.deepEqual(closeTabsToRight(pinned, 'a', { skipDirty: false }).tabs.map((t) => t.key), ['recent', 'a'])

  const allDefault = closeAllClosableTabs(pinned)
  assert.deepEqual(allDefault.tabs.map((t) => t.key), ['recent', 'b'])
  assert.equal(allDefault.activeKey, 'b')
  const allForce = closeAllClosableTabs(pinned, { skipDirty: false })
  assert.deepEqual(allForce.tabs.map((t) => t.key), ['recent'])
  assert.equal(allForce.activeKey, 'recent')

  const prunedDefault = pruneTabs(pinned, new Set(['a', 'd']))
  assert.deepEqual(prunedDefault.tabs.map((t) => t.key), ['recent', 'a', 'b', 'd'])
  assert.equal(prunedDefault.activeKey, 'd')
  const prunedStrict = pruneTabs(pinned, new Set(['a']), { keepDirty: false })
  assert.deepEqual(prunedStrict.tabs.map((t) => t.key), ['recent', 'a'])
  assert.equal(prunedStrict.activeKey, 'a')
})

test('tab-strip-model: updateTabMeta auto-promotes dirty preview and computeKeptAliveKeys bounds clean MRU', () => {
  const initial: TabStripState = {
    tabs: [
      { key: 'recent', label: 'Recent', fixed: true },
      { key: 'a', label: 'Draft', preview: true, statusTone: 'working', statusLabel: 'Running' },
      { key: 'b', label: 'Clean 1' },
      { key: 'c', label: 'Clean 2' },
      { key: 'd', label: 'Clean 3' },
      { key: 'e', label: 'Protected' },
    ],
    activeKey: 'b',
    mru: ['b', 'c', 'd', 'e', 'a'],
  }

  const dirtied = updateTabMeta(initial, 'a', { dirty: true, label: 'Draft *' })
  const tabA = dirtied.tabs.find((t) => t.key === 'a')!
  assert.ok(tabA.dirty === true && tabA.preview === false && tabA.label === 'Draft *')

  const cleared = updateTabMeta(dirtied, 'a', { statusTone: undefined, statusLabel: undefined })
  const clearedA = cleared.tabs.find((t) => t.key === 'a')!
  assert.ok(clearedA.statusTone === undefined && clearedA.statusLabel === undefined)
  assert.equal(updateTabMeta(cleared, 'a', { statusTone: undefined }), cleared)

  assert.deepEqual(
    [...computeKeptAliveKeys(cleared, { protectedKeys: new Set(['e', 'already-closed']), cleanMruLimit: 1 })].sort(),
    ['a', 'b', 'c', 'e', 'recent'],
  )
  assert.deepEqual(
    [...computeKeptAliveKeys(cleared, { protectedKeys: new Set(['e']), cleanMruLimit: 0 })].sort(),
    ['a', 'b', 'e', 'recent'],
  )
})

test('TabStrip SSR renderToString renders workspace and panel variants cleanly', () => {
  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', icon: 'clock', fixed: true },
    {
      key: 'n1',
      label: 'Architecture',
      icon: 'file-text',
      preview: true,
      statusTone: 'background',
      statusLabel: 'Background running',
    },
    {
      key: 'n2',
      label: 'Sprint Plan',
      icon: 'message-square',
      dirty: true,
      statusTone: 'working',
      statusLabel: 'Running',
    },
    { key: 'n3', label: 'Draft Notes', icon: 'file-text', dirty: true },
  ]

  const workspaceHtml = renderToString(
    <TabStrip
      items={items}
      activeKey="n2"
      variant="workspace"
      ariaLabel="Workspace tabs"
      onActivate={() => {}}
      onClose={() => {}}
      afterList={<button type="button" className="test-after-list">+</button>}
      trailing={<span className="test-trailing">end</span>}
    />,
  )
  for (const pat of [
    /helmx-tab-strip-workspace/, /role="tablist"/, /aria-label="Workspace tabs"/, /aria-selected="true"/,
    /is-preview/, /has-indicator/, /helmx-tab-strip-dirty/, /helmx-status-light-sm/, /helmx-status-light-background/,
    /status-dot-background/, /title="Background running"/, /helmx-status-light-working/, /status-dot-working/,
    /title="Running"/, /helmx-tab-strip-after-list/, /helmx-tab-strip-trailing/,
  ]) {
    assert.match(workspaceHtml, pat)
  }
  assert.doesNotMatch(workspaceHtml, /helmx-sr-only/)
  assert.doesNotMatch(workspaceHtml, /Close Recent/)

  const ssrHost = document.createElement('div')
  ssrHost.innerHTML = workspaceHtml
  const stripRoot = ssrHost.querySelector<HTMLElement>('.helmx-tab-strip-workspace')!
  const children = [...stripRoot.children]
  const idx = (cls: string) => children.findIndex((el) => el.classList.contains(cls))
  assert.ok(
    idx('helmx-tab-strip-list') >= 0 &&
      idx('helmx-tab-strip-compact') > idx('helmx-tab-strip-list') &&
      idx('helmx-tab-strip-after-list') > idx('helmx-tab-strip-compact') &&
      idx('helmx-tab-strip-end') > idx('helmx-tab-strip-after-list'),
  )
  assert.ok(stripRoot.querySelector('[role="tablist"] .test-after-list') === null)

  const n2Item = ssrHost.querySelector<HTMLElement>('.helmx-tab-strip-item[data-tab-key="n2"]')!
  assert.ok(n2Item.querySelector('.helmx-tab-strip-trigger .helmx-status-light') === null)
  assert.ok(n2Item.querySelector('.helmx-tab-strip-close .helmx-status-light-working') !== null)
  assert.ok(n2Item.querySelector('.helmx-tab-strip-dirty') === null)
  assert.ok(
    ssrHost.querySelector('.helmx-tab-strip-item[data-tab-key="n3"] .helmx-tab-strip-close .helmx-tab-strip-dirty'),
  )

  const panelHtml = renderToString(
    <TabStrip items={items} activeKey="recent" variant="panel" ariaLabel="Notes tabs" onActivate={() => {}} />,
  )
  assert.match(panelHtml, /helmx-tab-strip-panel/)
  assert.match(panelHtml, /data-variant="panel"/)
  ssrHost.innerHTML = panelHtml
  const panelChildren = [
    ...ssrHost.querySelector('.helmx-tab-strip-item[data-tab-key="n2"] .helmx-tab-strip-trigger')!.children,
  ]
  assert.ok(
    panelChildren.findIndex((el) => el.classList.contains('helmx-tab-strip-label')) >= 0 &&
      panelChildren.findIndex((el) => el.classList.contains('helmx-tab-strip-status')) >
        panelChildren.findIndex((el) => el.classList.contains('helmx-tab-strip-label')),
  )
})

test('TabStrip DOM: zero nested buttons, roving nav, Mod+W ignored, clicks, auto-scroll', async () => {
  const activated: string[] = []
  const pinned: string[] = []
  const closed: string[] = []
  const scrolledKeys: string[] = []
  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', fixed: true },
    { key: 'preview-1', label: 'Preview Note', preview: true },
    { key: 'dirty-1', label: 'Editing Note', dirty: true, statusTone: 'blocked' },
  ]

  const probe = document.createElement('div')
  const protos = [
    Object.getPrototypeOf(probe),
    Object.getPrototypeOf(Object.getPrototypeOf(probe)),
    Object.getPrototypeOf(Object.getPrototypeOf(Object.getPrototypeOf(probe))),
  ] as Array<{ scrollIntoView?: unknown }>
  const saved = protos.map((p) => ({ p, had: Object.hasOwn(p, 'scrollIntoView'), val: p.scrollIntoView }))
  protos[0]!.scrollIntoView = function (this: Element) {
    const k = this.getAttribute('data-tab-key')
    if (k) scrolledKeys.push(k)
  }

  const stripEl = (activeKey: string) => (
    <TabStrip
      items={items}
      activeKey={activeKey}
      variant="workspace"
      ariaLabel="Open workspace tabs"
      onActivate={(k) => activated.push(k)}
      onPin={(k) => pinned.push(k)}
      onClose={(k) => closed.push(k)}
    />
  )

  try {
    await withMountedRoot(stripEl('preview-1'), async ({ host, rerender }) => {
      const buttons = [...host.querySelectorAll('button')]
      assert.ok(buttons.length >= 5)
      for (const btn of buttons) assert.ok(btn.querySelector('button') === null)
      assert.deepEqual(scrolledKeys, ['preview-1'])

      const tabButtons = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      assert.equal(tabButtons.length, 3)
      assert.deepEqual(tabButtons.map((b) => b.tabIndex), [-1, 0, -1])
      assert.equal(tabButtons[1]!.getAttribute('aria-selected'), 'true')

      await actRender(() => tabButtons[1]!.focus())
      await actKey(tabButtons[1]!, 'ArrowRight')
      assert.ok(
        document.activeElement === tabButtons[2] &&
          tabButtons[2]!.tabIndex === 0 &&
          tabButtons[1]!.tabIndex === -1,
      )
      await actKey(tabButtons[2]!, 'ArrowRight')
      assert.ok(document.activeElement === tabButtons[0])
      await actKey(tabButtons[0]!, 'ArrowLeft')
      assert.ok(document.activeElement === tabButtons[2])
      await actKey(tabButtons[2]!, 'Home')
      assert.ok(document.activeElement === tabButtons[0])
      await actKey(tabButtons[0]!, 'End')
      assert.ok(document.activeElement === tabButtons[2])

      const ctrlW = new KeyboardEvent('keydown', { key: 'w', ctrlKey: true, bubbles: true, cancelable: true })
      const metaW = new KeyboardEvent('keydown', { key: 'w', metaKey: true, bubbles: true, cancelable: true })
      const altLeft = new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true })
      await actRender(() => {
        tabButtons[2]!.dispatchEvent(ctrlW)
        tabButtons[2]!.dispatchEvent(metaW)
        tabButtons[2]!.dispatchEvent(altLeft)
      })
      assert.ok(!ctrlW.defaultPrevented && !metaW.defaultPrevented && !altLeft.defaultPrevented && closed.length === 0)

      await actRender(() => {
        tabButtons[0]!.click()
        tabButtons[0]!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
        tabButtons[1]!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
        tabButtons[2]!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })
      assert.deepEqual(activated, ['recent'])
      assert.deepEqual(pinned, ['preview-1'])

      const closePreviewBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Close Preview Note"]')!
      assert.ok(closePreviewBtn !== null && host.querySelector('button[aria-label="Close Recent"]') === null)
      await actClick(closePreviewBtn)
      assert.deepEqual(closed, ['preview-1'])
      assert.deepEqual(activated, ['recent'])

      const dirtyItem = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="dirty-1"]')!
      const fixedItem = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="recent"]')!
      const middleDown = new MouseEvent('mousedown', { button: 1, bubbles: true, cancelable: true })
      await actRender(() => {
        dirtyItem.dispatchEvent(middleDown)
        dirtyItem.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }))
        fixedItem.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }))
      })
      assert.equal(middleDown.defaultPrevented, true)
      assert.deepEqual(closed, ['preview-1', 'dirty-1'])

      scrolledKeys.length = 0
      await rerender(stripEl('dirty-1'))
      assert.deepEqual(scrolledKeys, ['dirty-1'])

      for (const p of protos) p.scrollIntoView = undefined
      await rerender(stripEl('recent'))
      assert.deepEqual(scrolledKeys, ['dirty-1'])
    })
  } finally {
    for (const { p, had, val } of saved) {
      if (had) p.scrollIntoView = val
      else delete p.scrollIntoView
    }
  }
})

test('TabStrip DOM: per-tab contextmenu, active-tab "..." actions menu, overflow popover labels', async () => {
  const events: string[] = []
  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', fixed: true },
    { key: 't1', label: 'Alpha', preview: true },
    { key: 't2', label: 'Beta', dirty: true, statusTone: 'done', statusLabel: 'Completed' },
    { key: 't3', label: 'Gamma', dirty: true },
  ]
  const origCW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
  const origSW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollWidth')
  Object.defineProperties(HTMLElement.prototype, {
    clientWidth: { configurable: true, get: () => 200 },
    scrollWidth: { configurable: true, get: () => 480 },
  })
  const customLabels = {
    close: '关闭', closeOthers: '关闭其他', closeToRight: '关闭右侧', closeAll: '全部关闭',
    pin: '固定页签', allTabs: '全部已打开页签', openTabsCount: (n: number) => `共 ${n} 个页签`, tabActions: '页签操作',
  }
  const stripEl = (activeKey: string) => (
    <TabStrip
      items={items}
      activeKey={activeKey}
      variant="panel"
      ariaLabel="Notes tabs"
      onActivate={(k) => events.push(`activate:${k}`)}
      onPin={(k) => events.push(`pin:${k}`)}
      onClose={(k) => events.push(`close:${k}`)}
      onCloseOthers={(k) => events.push(`closeOthers:${k}`)}
      onCloseToRight={(k) => events.push(`closeToRight:${k}`)}
      onCloseAll={() => events.push('closeAll')}
      labels={customLabels}
    />
  )

  try {
    await withMountedRoot(stripEl('t1'), async ({ host, rerender }) => {
      const stripRoot = host.querySelector<HTMLDivElement>('.helmx-tab-strip')!
      assert.equal(stripRoot.getAttribute('data-overflowing'), 'true')
      assert.equal(stripRoot.getAttribute('data-multi-tabs'), 'true')

      const t1Item = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="t1"]')!
      const t1Btn = t1Item.querySelector<HTMLButtonElement>('button[role="tab"]')!
      const shiftCtx = ctxEvent({ clientX: 120, clientY: 20, shiftKey: true })
      await actEvent(t1Item, shiftCtx)
      assert.equal(shiftCtx.defaultPrevented, false)
      assert.equal(document.body.querySelectorAll('[role="menu"]').length, 0)

      const ctx = ctxEvent({ clientX: 120, clientY: 20 })
      await actEvent(t1Item, ctx)
      assert.equal(ctx.defaultPrevented, true)
      assert.equal(t1Item.getAttribute('data-context-menu-open'), 'true')
      assert.deepEqual(menuLabels(), ['固定页签', '关闭', '关闭其他', '关闭右侧', '全部关闭'])
      await actKey(document.body.querySelector('[role="menu"]')!, 'Escape')
      await settleMenuClose()
      assert.equal(t1Item.getAttribute('data-context-menu-open'), null)
      assert.ok(document.activeElement === t1Btn)

      const stripMenuBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-menu-btn')!
      assert.equal(stripMenuBtn.getAttribute('aria-haspopup'), 'menu')
      assert.equal(stripMenuBtn.getAttribute('aria-label'), '页签操作')
      await openMenuBtn(stripMenuBtn)
      assert.deepEqual(menuLabels(), ['固定页签', '关闭', '关闭其他', '关闭右侧', '全部关闭'])
      await actClick(document.body.querySelector('[role="menuitem"]'))
      assert.deepEqual(events, ['pin:t1'])
      await settleMenuClose()

      await rerender(stripEl('recent'))
      await openMenuBtn(host.querySelector('.helmx-tab-strip-menu-btn'))
      assert.deepEqual(menuLabels(), ['关闭其他', '关闭右侧', '全部关闭'])
      await actClick(document.body.querySelectorAll('[role="menuitem"]')[1])
      assert.deepEqual(events, ['pin:t1', 'closeToRight:recent'])
      await settleMenuClose()

      const overflowBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-overflow-btn')!
      assert.equal(overflowBtn.getAttribute('aria-label'), '全部已打开页签')
      await actClick(overflowBtn)
      const popover = document.body.querySelector<HTMLElement>('.helmx-tab-strip-popover')!
      assert.ok(popover.textContent?.includes('共 4 个页签'))
      assert.ok(popover.querySelector('.helmx-tab-strip-popover-leading .helmx-status-light') === null)
      assert.ok(popover.querySelector('.popover-item-trailing .helmx-status-light-done .status-dot-done'))
      assert.ok(popover.querySelector('.popover-item-trailing .helmx-tab-strip-dirty'))
      for (const btn of popover.querySelectorAll('button')) assert.ok(btn.querySelector('button') === null)

      await actClick(popover.querySelector('button[aria-label="关闭 Beta"]'))
      assert.deepEqual(events, ['pin:t1', 'closeToRight:recent', 'close:t2'])

      const gammaBtn = [...popover.querySelectorAll<HTMLButtonElement>('.helmx-tab-strip-popover-item')].find((b) =>
        b.textContent?.includes('Gamma'),
      )
      await actClick(gammaBtn)
      assert.deepEqual(events, ['pin:t1', 'closeToRight:recent', 'close:t2', 'activate:t3'])
      assert.ok(document.body.querySelector('.helmx-tab-strip-popover') === null)
    })
  } finally {
    if (origCW) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origCW)
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth
    if (origSW) Object.defineProperty(HTMLElement.prototype, 'scrollWidth', origSW)
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollWidth
  }
})

test('TabStrip DOM: renderMenuItems renders custom items with separator semantics and hides when empty', async () => {
  const events: string[] = []
  const itemsOnlyStandby: TabStripItem[] = [{ key: 'agent:assistant', label: 'New topic · Assistant', fixed: true }]

  await withMountedRoot(
    <TabStrip
      items={itemsOnlyStandby}
      activeKey="agent:assistant"
      variant="workspace"
      ariaLabel="Workspace tabs"
      onActivate={(k) => events.push(`activate:${k}`)}
      onCloseOthers={(k) => events.push(`closeOthers:${k}`)}
      onCloseToRight={(k) => events.push(`closeToRight:${k}`)}
      onCloseAll={() => events.push('closeAll')}
      renderMenuItems={(item, closeMenu) => (
        <DropdownMenuItem icon="columns" onSelect={() => { closeMenu(); events.push(`split:${item.key}`) }}>
          Split right
        </DropdownMenuItem>
      )}
    />,
    async ({ host, rerender }) => {
      await openMenuBtn(host.querySelector('.helmx-tab-strip-menu-btn'))
      assert.deepEqual(menuLabels(), ['Split right', 'Close Others', 'Close Tabs to the Right', 'Close All'])
      assert.equal(document.body.querySelectorAll('[role="separator"]').length, 1)
      await actClick(document.body.querySelector('[role="menuitem"]'))
      assert.deepEqual(events, ['split:agent:assistant'])
      assert.equal(document.body.querySelectorAll('[role="menuitem"]').length, 0)
      await settleMenuClose()

      const standbyItem = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="agent:assistant"]')!
      const ctx = ctxEvent({ clientX: 40, clientY: 20 })
      await actEvent(standbyItem, ctx)
      assert.equal(ctx.defaultPrevented, true)
      assert.deepEqual(menuLabels(), ['Split right', 'Close Others', 'Close Tabs to the Right', 'Close All'])
      await actKey(document.body.querySelector('[role="menu"]')!, 'Escape')
      await settleMenuClose()

      const multiItems: TabStripItem[] = [{ key: 'a', label: 'Alpha' }, { key: 'b', label: 'Beta' }]
      const renderSelective = (item: TabStripItem, closeMenu: () => void) =>
        item.key === 'a'
          ? (
              <DropdownMenuItem
                onSelect={() => {
                  closeMenu()
                  events.push(`custom:${item.key}`)
                }}
              >
                Custom Action
              </DropdownMenuItem>
            )
          : null

      await rerender(
        <TabStrip
          items={multiItems}
          activeKey="a"
          variant="workspace"
          ariaLabel="Workspace tabs"
          onActivate={() => {}}
          renderMenuItems={renderSelective}
        />,
      )
      await openMenuBtn(host.querySelector('.helmx-tab-strip-menu-btn'))
      assert.deepEqual(menuLabels(), ['Custom Action'])
      assert.equal(document.body.querySelectorAll('[role="separator"]').length, 0)
      await actClick(document.body.querySelector('[role="menuitem"]'))
      assert.deepEqual(events, ['split:agent:assistant', 'custom:a'])
      await settleMenuClose()

      await rerender(
        <TabStrip
          items={multiItems}
          activeKey="b"
          variant="workspace"
          ariaLabel="Workspace tabs"
          onActivate={() => {}}
          renderMenuItems={renderSelective}
        />,
      )
      assert.ok(host.querySelector('.helmx-tab-strip-menu-btn') === null)
    },
  )
})

test('TabStrip leading slot renders before tablist and empty activeKey exposes Close All only', async () => {
  const items: TabStripItem[] = [{ key: 'a', label: 'Alpha', fixed: true }, { key: 'b', label: 'Beta' }]
  const leading = <button type="button" className="test-leading-btn">Back</button>
  const ssrHtml = renderToString(
    <TabStrip
      items={items}
      activeKey="a"
      variant="panel"
      ariaLabel="Panel tabs"
      leading={leading}
      onActivate={() => {}}
    />,
  )
  const leadIdx = ssrHtml.indexOf('helmx-tab-strip-leading')
  assert.ok(leadIdx >= 0 && leadIdx < ssrHtml.indexOf('role="tablist"'))

  await withMountedRoot(
    <TabStrip
      items={items}
      activeKey="a"
      variant="panel"
      ariaLabel="Panel tabs"
      leading={leading}
      onActivate={() => {}}
    />,
    async ({ host }) => {
      const leadingEl = host.querySelector<HTMLElement>('.helmx-tab-strip-leading')!
      const tablistEl = host.querySelector<HTMLElement>('[role="tablist"]')!
      assert.ok(leadingEl.nextElementSibling === tablistEl)
      const tabs = [...tablistEl.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      await actRender(() => tabs[0]!.focus())
      await actKey(tabs[0]!, 'ArrowRight')
      assert.ok(document.activeElement === tabs[1])
    },
  )

  const customCalled: string[] = []
  let closeAllCalls = 0
  await withMountedRoot(
    <TabStrip
      items={[{ key: 'a', label: 'Alpha' }, { key: 'b', label: 'Beta' }]}
      activeKey=""
      variant="panel"
      ariaLabel="Panel tabs"
      onActivate={() => {}}
      onClose={() => {}}
      onCloseOthers={() => {}}
      onCloseAll={() => { closeAllCalls += 1 }}
      renderMenuItems={(item) => {
        customCalled.push(item.key)
        return <div>Custom {item.key}</div>
      }}
    />,
    async ({ host }) => {
      assert.deepEqual(customCalled, [])
      assert.equal(host.querySelectorAll('[role="tab"][aria-selected="true"]').length, 0)
      const menuBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-menu-btn')!
      await actRender(() => {
        menuBtn.dispatchEvent(ptrEvent('pointerdown', { button: 0 }))
        menuBtn.click()
      })
      assert.deepEqual(menuLabels(), ['Close All'])
      await actClick(document.body.querySelector('[role="menuitem"]'))
      assert.equal(closeAllCalls, 1)
    },
  )
})

test('TabStrip mobile compact trigger: back button, label/status, count fallback, switcher', async () => {
  const events: string[] = []
  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', icon: 'clock', fixed: true },
    { key: 'n1', label: 'Architecture', icon: 'file-text', preview: true, subtitle: 'docs/arch.md' },
    {
      key: 'n2',
      label: 'Sprint Plan',
      icon: 'message-square',
      dirty: true,
      statusTone: 'working',
      statusLabel: 'Running',
    },
  ]
  const stripEl = (activeKey: string, extra?: Partial<Parameters<typeof TabStrip>[0]>) => (
    <TabStrip
      items={items}
      activeKey={activeKey}
      variant="panel"
      ariaLabel="Notes tabs"
      onActivate={(k) => events.push(`activate:${k}`)}
      {...extra}
    />
  )

  await withMountedRoot(
    stripEl('n2', {
      onClose: (k) => events.push(`close:${k}`),
      onPin: (k) => events.push(`pin:${k}`),
      onCloseOthers: (k) => events.push(`closeOthers:${k}`),
      onCloseAll: () => events.push('closeAll'),
    }),
    async ({ host, rerender }) => {
      const compact = host.querySelector<HTMLDivElement>('.helmx-tab-strip-compact')!
      for (const btn of compact.querySelectorAll('button')) assert.ok(btn.querySelector('button') === null)

      const backBtn = compact.querySelector<HTMLButtonElement>('.helmx-tab-strip-compact-back')!
      assert.equal(backBtn.getAttribute('aria-label'), 'Recent')

      const triggerBtn = compact.querySelector<HTMLButtonElement>('.helmx-tab-strip-compact-trigger')!
      assert.equal(triggerBtn.getAttribute('aria-haspopup'), 'dialog')
      assert.equal(triggerBtn.querySelector('.helmx-tab-strip-compact-label')?.textContent, 'Sprint Plan')
      assert.ok(triggerBtn.querySelector('.helmx-tab-strip-dirty') === null)
      assert.ok(triggerBtn.querySelector('.helmx-status-light-working'))
      const cChildren = [...triggerBtn.children]
      const cIdx = (cls: string) => cChildren.findIndex((el) => el.classList.contains(cls))
      assert.ok(
        cIdx('helmx-tab-strip-compact-label') >= 0 &&
          cIdx('helmx-tab-strip-status') > cIdx('helmx-tab-strip-compact-label') &&
          cIdx('helmx-tab-strip-compact-chevron') > cIdx('helmx-tab-strip-status'),
      )
      assert.ok(triggerBtn.querySelector('.helmx-tab-strip-overflow-count') === null)

      await actClick(backBtn)
      assert.deepEqual(events, ['activate:recent'])

      await actClick(triggerBtn)
      const dialog = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
      assert.ok(dialog.querySelector('.helmx-tab-switcher-footer') === null)
      const moreBtn = dialog.querySelector<HTMLButtonElement>('.helmx-tab-switcher-more-btn')!
      await openMenuBtn(moreBtn)
      assert.deepEqual(
        [...document.body.querySelectorAll<HTMLElement>('.helmx-tab-switcher-menu [role="menuitem"]')].map((e) =>
          e.textContent?.trim(),
        ),
        ['Close Others', 'Close All'],
      )
      await openMenuBtn(moreBtn)
      assert.deepEqual(
        [...dialog.querySelectorAll<HTMLElement>('.helmx-tab-switcher-row')].map((e) => e.getAttribute('data-tab-key')),
        ['recent', 'n1', 'n2'],
      )
      await actClick(dialog.querySelector('.helmx-tab-switcher-row[data-tab-key="n1"] .helmx-tab-switcher-item'))
      assert.deepEqual(events, ['activate:recent', 'activate:n1'])
      assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null)

      await rerender(stripEl('recent'))
      assert.ok(host.querySelector('.helmx-tab-strip-compact-back') === null)
      assert.equal(host.querySelector('.helmx-tab-strip-compact-label')?.textContent, 'Recent')

      await rerender(stripEl('', { labels: { openTabsCount: (count) => `共 ${count} 个页签` } }))
      assert.equal(host.querySelector('.helmx-tab-strip-compact-label')?.textContent, '共 3 个页签')
    },
  )
})

test('TabStrip compactSections: extra sections, badges, selection, cross-section nav, search', async () => {
  const activated: string[] = []
  const selectedPanels: string[] = []
  const selectedTools: string[] = []
  const items: TabStripItem[] = [
    { key: 'tab-1', label: 'Artifacts', icon: 'paperclip' },
    { key: 'tab-2', label: '#11 Subagent', icon: 'message-square', subtitle: 'worker' },
  ]
  const compactSections: TabSwitcherSection[] = [
    {
      label: 'Workbench',
      items: [
        {
          key: 'panel-changes',
          label: 'Changes',
          icon: 'file-diff',
          title: 'Git workspace diff',
          subtitle: '3 modified files',
          trailing: <Badge tone="warn">3</Badge>,
        },
        { key: 'panel-tasks', label: 'Tasks', icon: 'git-branch', trailing: <Badge tone="accent">2</Badge> },
      ],
      onSelect: (k) => selectedPanels.push(k),
    },
    {
      label: 'Utilities',
      items: [
        { key: 'util-logs', label: 'Logs', icon: 'terminal', subtitle: 'runtime output' },
        { key: 'util-metrics', label: 'Metrics', icon: 'activity' },
      ],
      onSelect: (k) => selectedTools.push(k),
    },
  ]

  await withMountedRoot(
    <TabStrip
      items={items}
      activeKey="tab-1"
      variant="panel"
      ariaLabel="Right panel tabs"
      onActivate={(k) => activated.push(k)}
      compactSections={compactSections}
    />,
    async ({ host }) => {
      const triggerBtn = host.querySelector<HTMLButtonElement>('.helmx-tab-strip-compact-trigger')!
      await actClick(triggerBtn)
      const dialog = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
      assert.deepEqual(
        [...dialog.querySelectorAll('.helmx-tab-switcher-section-label')].map((e) => e.textContent?.trim()),
        ['Workbench', 'Utilities'],
      )
      const changesRow = dialog.querySelector<HTMLElement>(
        '.helmx-tab-switcher-row[data-section-item-key="panel-changes"]',
      )!
      assert.ok(changesRow.querySelector('svg.lucide-file-diff'))
      assert.equal(changesRow.querySelector('.helmx-tab-switcher-trailing .badge')?.textContent?.trim(), '3')
      assert.equal(changesRow.querySelector('.helmx-tab-switcher-subtitle')?.textContent?.trim(), '3 modified files')
      for (const btn of dialog.querySelectorAll('button')) assert.ok(btn.querySelector('button') === null)

      await actClick(
        dialog.querySelector('.helmx-tab-switcher-row[data-section-item-key="panel-tasks"] .helmx-tab-switcher-item'),
      )
      assert.deepEqual(selectedPanels, ['panel-tasks'])
      assert.deepEqual(activated, [])
      assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null)

      await actClick(triggerBtn)
      const d2 = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
      const s2 = d2.querySelector<HTMLInputElement>('.helmx-tab-switcher-search input')!
      assert.equal(
        d2.querySelector('.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-tab-key'),
        'tab-1',
      )
      await actRender(() => s2.focus())
      await actKey(s2, 'ArrowDown')
      await actKey(s2, 'ArrowDown')
      assert.equal(
        d2.querySelector('.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-section-item-key'),
        'panel-changes',
      )
      await actKey(s2, 'End')
      assert.equal(
        d2.querySelector('.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-section-item-key'),
        'util-metrics',
      )
      await actKey(s2, 'Enter')
      assert.deepEqual(selectedTools, ['util-metrics'])
      assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null)

      await actClick(triggerBtn)
      const d3 = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
      const s3 = d3.querySelector<HTMLInputElement>('.helmx-tab-switcher-search input')!
      await actType(s3, 'workspace diff')
      assert.equal(d3.querySelectorAll('.helmx-tab-switcher-row[data-tab-key]').length, 0)
      assert.deepEqual(
        [...d3.querySelectorAll('.helmx-tab-switcher-section-label')].map((e) => e.textContent?.trim()),
        ['Workbench'],
      )
      assert.deepEqual(
        [...d3.querySelectorAll('.helmx-tab-switcher-row[data-section-item-key]')].map((e) =>
          e.getAttribute('data-section-item-key'),
        ),
        ['panel-changes'],
      )
      assert.ok(d3.querySelector('.empty-state') === null)
      assert.equal(
        d3.querySelector('.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-section-item-key'),
        'panel-changes',
      )

      await actType(s3, 'zzz-no-match')
      assert.equal(d3.querySelectorAll('.helmx-tab-switcher-row').length, 0)
      assert.equal(d3.querySelectorAll('.helmx-tab-switcher-section').length, 0)
      assert.ok(d3.querySelector('.empty-state') !== null)

      await actType(s3, 'runtime output')
      await actKey(s3, 'Enter')
      assert.deepEqual(selectedTools, ['util-metrics', 'util-logs'])
    },
  )
})

test('TabStrip dismisses compact dialog, overflow popover, actions menu on nav & visible=false', async () => {
  const items: TabStripItem[] = [
    { key: 'a', label: 'Alpha', preview: true },
    { key: 'b', label: 'Beta' },
    { key: 'c', label: 'Gamma' },
  ]
  const stripEl = (visible = true) => (
    <TabStrip
      items={items}
      activeKey="a"
      variant="panel"
      visible={visible}
      ariaLabel="Panel tabs"
      onActivate={() => {}}
      onPin={() => {}}
      onClose={() => {}}
      onCloseOthers={() => {}}
      onCloseAll={() => {}}
    />
  )

  await withMountedRoot(stripEl(true), async ({ host, rerender }) => {
    const surfaces: Array<{ open: () => Promise<void>; sel: string; settle?: boolean }> = [
      {
        open: () => actClick(host.querySelector('.helmx-tab-strip-compact-trigger')),
        sel: '.helmx-tab-switcher[role="dialog"]',
      },
      { open: () => actClick(host.querySelector('.helmx-tab-strip-overflow-btn')), sel: '.helmx-tab-strip-popover' },
      { open: () => openMenuBtn(host.querySelector('.helmx-tab-strip-menu-btn')), sel: '[role="menu"]', settle: true },
    ]
    for (const s of surfaces) {
      for (const evName of ['popstate', 'hashchange'] as const) {
        await s.open()
        assert.ok(document.body.querySelector(s.sel) !== null)
        await actEvent(window, new Event(evName))
        assert.ok(document.body.querySelector(s.sel) === null)
        if (s.settle) await settleMenuClose()
      }
      await s.open()
      assert.ok(document.body.querySelector(s.sel) !== null)
      await rerender(stripEl(false))
      assert.ok(document.body.querySelector(s.sel) === null)
      if (s.settle) await settleMenuClose()
      await rerender(stripEl(true))
      assert.ok(document.body.querySelector(s.sel) === null)
    }
  })
})

test('TabStrip overflow Popover group headers and closeShortcut tooltip/menu behavior', async () => {
  const items: TabStripItem[] = [
    { key: 'c/1', label: 'Active Chat' },
    { key: 'c/2', label: 'Inactive Chat' },
    { key: 'n/1', label: 'arch.md' },
    { key: 'n/2', label: 'plan.md' },
  ]
  const overflowGroups = [
    { id: 'conversations', label: 'Conversations', itemKeys: ['c/1', 'c/2'] },
    { id: 'notes', label: 'Notes', itemKeys: ['n/1', 'n/2'] },
  ]

  await withMountedRoot(
    <TabStrip
      items={items}
      activeKey="c/1"
      variant="workspace"
      ariaLabel="Workspace tabs"
      overflowGroups={overflowGroups}
      closeShortcut="Alt+W"
      onActivate={() => {}}
      onClose={() => {}}
      onCloseAll={() => {}}
    />,
    async ({ host }) => {
      await actClick(host.querySelector('.helmx-tab-strip-overflow-btn'))
      const groupHeaders = [...document.body.querySelectorAll<HTMLElement>('.helmx-tab-strip-popover-group-header')]
      assert.equal(groupHeaders.length, 2)
      assert.deepEqual(
        groupHeaders.map((e) => e.querySelector('.helmx-tab-strip-popover-group-label')?.textContent),
        ['Conversations', 'Notes'],
      )
      await actClick(host.querySelector('.helmx-tab-strip-overflow-btn'))
      // Why: the popover's deferred close-focus would otherwise suppress the next focus tooltip.
      await settleMenuClose()

      const activeClose = host.querySelector<HTMLButtonElement>('[data-tab-key="c/1"] .helmx-tab-strip-close')!
      const inactiveClose = host.querySelector<HTMLButtonElement>('[data-tab-key="c/2"] .helmx-tab-strip-close')!
      assert.equal(activeClose.getAttribute('aria-label'), 'Close Active Chat')
      assert.equal(inactiveClose.getAttribute('aria-label'), 'Close Inactive Chat')
      assert.equal(activeClose.getAttribute('title'), null)

      await actRender(() => activeClose.focus())
      assert.equal(document.body.querySelector('.helmx-tooltip-content')?.textContent, 'Close (Alt+W)')
      await actRender(() => { activeClose.blur(); inactiveClose.focus() })
      assert.equal(document.body.querySelector('.helmx-tooltip-content')?.textContent, 'Close')

      await openMenuBtn(host.querySelector('.helmx-tab-strip-menu-btn'))
      const closeItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (e) => (e.textContent ?? '').includes('Close') && !(e.textContent ?? '').includes('All'),
      )!
      assert.equal(closeItem.querySelector('.helmx-kbd')?.textContent, 'Alt+W')
    },
  )
})

test('tab-strip-model: reorderTab & reorder geometry conserve pixel space and guard boundaries', () => {
  const initial: TabStripState = {
    tabs: [
      { key: 'fixed-1', label: 'Fixed 1', fixed: true },
      { key: 'a', label: 'A', preview: false },
      { key: 'b', label: 'B', preview: true },
      { key: 'c', label: 'C', preview: false },
    ],
    activeKey: 'a',
    mru: ['a', 'c', 'b'],
  }

  const s1 = reorderTab(initial, 'b', 3)
  assert.deepEqual(s1.tabs.map((t) => t.key), ['fixed-1', 'a', 'c', 'b'])
  assert.equal(s1.tabs[3]?.preview, true)
  assert.equal(s1.activeKey, 'a')
  assert.deepEqual(s1.mru, ['a', 'c', 'b'])

  const s2 = reorderTab(s1, 'b', 0)
  assert.deepEqual(s2.tabs.map((t) => t.key), ['fixed-1', 'b', 'a', 'c'])
  assert.equal(s2.tabs[1]?.preview, true)

  const s3 = reorderTab(s2, 'b', 99)
  assert.deepEqual(s3.tabs.map((t) => t.key), ['fixed-1', 'a', 'c', 'b'])
  const invalidMoves = [
    ['fixed-1', 2],
    ['missing', 2],
    ['a', 1],
    ['a', Number.NaN],
    ['a', Number.POSITIVE_INFINITY],
  ] as const
  for (const [k, idx] of invalidMoves) {
    assert.equal(reorderTab(s3, k, idx), s3)
  }

  const movable: TabReorderSnapshotItem[] = [
    { key: 'a', index: 0, left: 0, width: 80 },
    { key: 'b', index: 1, left: 82, width: 200 },
    { key: 'c', index: 2, left: 284, width: 80 },
  ]
  assert.equal(computeTabReorderGeometry(movable, 1, -40).targetIndex, 1)
  const bCross = computeTabReorderGeometry(movable, 1, -43)
  assert.equal(bCross.targetIndex, 0)
  assert.equal(bCross.shift, 202)
  assert.equal(
    computeTabReorderOffsetX({ fromKey: 'b', fromIndex: 1, targetIndex: 0, dx: bCross.dx, shift: bCross.shift }, 0),
    202,
  )

  assert.equal(computeTabReorderGeometry(movable, 0, 100).targetIndex, 0)
  assert.equal(computeTabReorderGeometry(movable, 0, 103).targetIndex, 1)
  const aToEnd = computeTabReorderGeometry(movable, 0, 400)
  assert.equal(aToEnd.dx, 284)
  assert.equal(aToEnd.targetIndex, 2)
  assert.equal(aToEnd.shift, 82)
  assert.equal(
    computeTabReorderOffsetX({ fromKey: 'a', fromIndex: 0, targetIndex: 2, dx: aToEnd.dx, shift: aToEnd.shift }, 1),
    -82,
  )
  assert.equal(
    computeTabReorderOffsetX({ fromKey: 'a', fromIndex: 0, targetIndex: 2, dx: aToEnd.dx, shift: aToEnd.shift }, 2),
    -82,
  )

  assert.ok(computeAutoScrollStep(10, 0, 300, 50, 200) < 0)
  assert.equal(computeAutoScrollStep(10, 0, 300, 0, 200), 0)
  assert.ok(computeAutoScrollStep(290, 0, 300, 50, 200) > 0)
  assert.equal(computeAutoScrollStep(290, 0, 300, 200, 200), 0)
  assert.equal(computeAutoScrollStep(150, 0, 300, 50, 200), 0)
})

test('TabStrip pointer reorder: drag with scrollLeft, click suppress, guards, Escape, live updates', async () => {
  const activated: string[] = []
  const reordered: Array<[string, number]> = []
  const closed: string[] = []
  const baseItems: TabStripItem[] = [
    { key: 'fixed', label: 'Fixed', fixed: true },
    { key: 't1', label: 'Tab 1' },
    { key: 't2', label: 'Tab 2' },
    { key: 't3', label: 'Tab 3' },
  ]
  const stripEl = (items: TabStripItem[], activeKey = 't1') => (
    <TabStrip
      items={items}
      activeKey={activeKey}
      variant="workspace"
      ariaLabel="Reorderable tabs"
      onActivate={(k) => activated.push(k)}
      onReorder={(k, idx) => reordered.push([k, idx])}
      onClose={(k) => closed.push(k)}
    />
  )

  await withMountedRoot(stripEl(baseItems), async ({ host, rerender }) => {
    const listEl = stubTabRects(host, { fixed: [0, 80], t1: [82, 100], t2: [184, 100], t3: [286, 100] })
    const strip = host.querySelector<HTMLDivElement>('.helmx-tab-strip')!
    const t2Item = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="t2"]')!
    const t2Btn = t2Item.querySelector<HTMLButtonElement>('[role="tab"]')!

    // 1. Touch ignored
    await actRender(() => {
      t2Item.dispatchEvent(
        ptrEvent('pointerdown', { button: 0, pointerId: 1, pointerType: 'touch', clientX: 200, clientY: 20 }),
      )
      window.dispatchEvent(ptrEvent('pointermove', { pointerId: 1, pointerType: 'touch', clientX: 350, clientY: 20 }))
    })
    assert.equal(strip.getAttribute('data-reordering'), null)
    await actEvent(window, ptrEvent('pointerup', { pointerId: 1, pointerType: 'touch', clientX: 350, clientY: 20 }))
    assert.deepEqual(reordered, [])

    // 2. Fixed tab & close button ignored
    const fixedItem = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="fixed"]')!
    const t2Close = t2Item.querySelector<HTMLButtonElement>('.helmx-tab-strip-close')!
    await actRender(() => {
      fixedItem.dispatchEvent(
        ptrEvent('pointerdown', { button: 0, pointerId: 2, pointerType: 'mouse', clientX: 40, clientY: 20 }),
      )
      window.dispatchEvent(ptrEvent('pointermove', { pointerId: 2, pointerType: 'mouse', clientX: 250, clientY: 20 }))
      window.dispatchEvent(ptrEvent('pointerup', { pointerId: 2, pointerType: 'mouse', clientX: 250, clientY: 20 }))
      t2Close.dispatchEvent(
        ptrEvent('pointerdown', { button: 0, pointerId: 3, pointerType: 'mouse', clientX: 275, clientY: 20 }),
      )
      window.dispatchEvent(ptrEvent('pointermove', { pointerId: 3, pointerType: 'mouse', clientX: 360, clientY: 20 }))
      window.dispatchEvent(ptrEvent('pointerup', { pointerId: 3, pointerType: 'mouse', clientX: 360, clientY: 20 }))
    })
    assert.deepEqual(reordered, [])

    // 3. Mouse drag + live metadata update + scrollLeft compensation + click suppression
    await actRender(() => {
      t2Item.dispatchEvent(
        ptrEvent('pointerdown', { button: 0, pointerId: 4, pointerType: 'mouse', clientX: 220, clientY: 20 }),
      )
      window.dispatchEvent(ptrEvent('pointermove', { pointerId: 4, pointerType: 'mouse', clientX: 260, clientY: 20 }))
    })
    assert.equal(strip.getAttribute('data-reordering'), 'true')
    assert.equal(t2Item.getAttribute('data-dragging'), 'true')

    const updatedItems = baseItems.map((it) =>
      it.key === 't1' ? { ...it, label: 'Tab 1 (working)', statusTone: 'working' as const } : it,
    )
    await rerender(stripEl(updatedItems))
    assert.equal(strip.getAttribute('data-reordering'), 'true')

    listEl.scrollLeft = 40
    await actRender(() => {
      window.dispatchEvent(ptrEvent('pointermove', { pointerId: 4, pointerType: 'mouse', clientX: 270, clientY: 20 }))
      window.dispatchEvent(ptrEvent('pointerup', { pointerId: 4, pointerType: 'mouse', clientX: 270, clientY: 20 }))
      t2Btn.click()
    })
    assert.deepEqual(reordered, [['t2', 3]])
    assert.deepEqual(activated, [])
    assert.equal(strip.getAttribute('data-reordering'), null)

    await settleMenuClose()
    await actClick(t2Btn)
    assert.deepEqual(activated, ['t2'])

    // 4. Escape cancels drag
    listEl.scrollLeft = 0
    await actRender(() => {
      t2Item.dispatchEvent(
        ptrEvent('pointerdown', { button: 0, pointerId: 5, pointerType: 'mouse', clientX: 220, clientY: 20 }),
      )
      window.dispatchEvent(ptrEvent('pointermove', { pointerId: 5, pointerType: 'mouse', clientX: 310, clientY: 20 }))
    })
    assert.equal(strip.getAttribute('data-reordering'), 'true')
    await actRender(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      window.dispatchEvent(ptrEvent('pointerup', { pointerId: 5, pointerType: 'mouse', clientX: 310, clientY: 20 }))
    })
    assert.equal(strip.getAttribute('data-reordering'), null)
    assert.equal(reordered.length, 1)

    // 5. Structural removal aborts drag
    await actRender(() => {
      t2Item.dispatchEvent(
        ptrEvent('pointerdown', { button: 0, pointerId: 6, pointerType: 'mouse', clientX: 220, clientY: 20 }),
      )
      window.dispatchEvent(ptrEvent('pointermove', { pointerId: 6, pointerType: 'mouse', clientX: 310, clientY: 20 }))
    })
    assert.equal(strip.getAttribute('data-reordering'), 'true')
    await rerender(stripEl(baseItems.filter((it) => it.key !== 't3')))
    assert.equal(strip.getAttribute('data-reordering'), null)
    assert.equal(closed.length, 0)
  })
})

test('TabStrip keyboard reorder: Alt+Shift+ArrowLeft/Right reorders non-fixed tabs and keeps focus', async () => {
  let latestKeys: string[] = []
  function Harness() {
    const [state, setState] = React.useState<TabStripState>({
      tabs: [
        { key: 'fixed', label: 'Fixed', fixed: true },
        { key: 'a', label: 'A' },
        { key: 'b', label: 'B' },
        { key: 'c', label: 'C' },
      ],
      activeKey: 'a',
      mru: ['a', 'b', 'c'],
    })
    latestKeys = state.tabs.map((t) => t.key)
    return (
      <TabStrip
        items={state.tabs}
        activeKey={state.activeKey}
        variant="workspace"
        ariaLabel="Keyboard reorder tabs"
        onActivate={() => {}}
        onReorder={(k, idx) => setState((prev) => reorderTab(prev, k, idx))}
      />
    )
  }

  await withMountedRoot(<Harness />, async ({ host }) => {
    const bBtn = host.querySelector<HTMLButtonElement>('[role="tab"][data-tab-key="b"]')!
    await actRender(() => bBtn.focus())
    await actKey(bBtn, 'ArrowRight', { altKey: true, shiftKey: true })
    assert.deepEqual(latestKeys, ['fixed', 'a', 'c', 'b'])
    assert.ok(document.activeElement === host.querySelector('[role="tab"][data-tab-key="b"]'))

    const aBtn = host.querySelector<HTMLButtonElement>('[role="tab"][data-tab-key="a"]')!
    await actRender(() => aBtn.focus())
    await actKey(aBtn, 'ArrowLeft', { altKey: true, shiftKey: true })
    assert.deepEqual(latestKeys, ['fixed', 'a', 'c', 'b'])
  })
})

test('TabStrip click tolerance: sub-threshold drift, slight drift, vertical abort, round-trip', async () => {
  const activated: string[] = []
  const reordered: Array<[string, number]> = []
  const items: TabStripItem[] = [
    { key: 'fixed', label: 'Fixed', fixed: true },
    { key: 't1', label: 'Tab 1' },
    { key: 't2', label: 'Tab 2' },
    { key: 't3', label: 'Tab 3' },
  ]

  await withMountedRoot(
    <TabStrip
      items={items}
      activeKey="t1"
      variant="workspace"
      ariaLabel="Click tolerance tabs"
      onActivate={(k) => activated.push(k)}
      onReorder={(k, idx) => reordered.push([k, idx])}
    />,
    async ({ host }) => {
      stubTabRects(host, { fixed: [0, 80], t1: [82, 100], t2: [184, 100], t3: [286, 100] })
      const strip = host.querySelector<HTMLDivElement>('.helmx-tab-strip')!
      const t2Item = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="t2"]')!
      const t2Btn = t2Item.querySelector<HTMLButtonElement>('[role="tab"]')!

      // 1. Sub-threshold (7px < 8px)
      await actRender(() => {
        t2Item.dispatchEvent(
          ptrEvent('pointerdown', { button: 0, pointerId: 10, pointerType: 'mouse', clientX: 220, clientY: 20 }),
        )
        window.dispatchEvent(
          ptrEvent('pointermove', { pointerId: 10, pointerType: 'mouse', clientX: 227, clientY: 20 }),
        )
      })
      assert.equal(strip.getAttribute('data-reordering'), null)
      await actRender(() => {
        window.dispatchEvent(ptrEvent('pointerup', { pointerId: 10, pointerType: 'mouse', clientX: 227, clientY: 20 }))
        t2Btn.click()
      })
      assert.deepEqual(activated, ['t2'])
      assert.deepEqual(reordered, [])

      // 2. Slight drift (12px) without crossing midpoint still activates
      await actRender(() => {
        t2Item.dispatchEvent(
          ptrEvent('pointerdown', { button: 0, pointerId: 11, pointerType: 'mouse', clientX: 220, clientY: 20 }),
        )
        window.dispatchEvent(
          ptrEvent('pointermove', { pointerId: 11, pointerType: 'mouse', clientX: 232, clientY: 20 }),
        )
      })
      assert.equal(strip.getAttribute('data-reordering'), 'true')
      await actEvent(window, ptrEvent('pointerup', { pointerId: 11, pointerType: 'mouse', clientX: 232, clientY: 20 }))
      assert.equal(strip.getAttribute('data-reordering'), null)
      assert.deepEqual(activated, ['t2', 't2'])

      // 3. Trailing click suppressed (activates once)
      await settleMenuClose()
      await actRender(() => {
        t2Item.dispatchEvent(
          ptrEvent('pointerdown', { button: 0, pointerId: 12, pointerType: 'mouse', clientX: 220, clientY: 20 }),
        )
        window.dispatchEvent(
          ptrEvent('pointermove', { pointerId: 12, pointerType: 'mouse', clientX: 232, clientY: 20 }),
        )
        window.dispatchEvent(ptrEvent('pointerup', { pointerId: 12, pointerType: 'mouse', clientX: 232, clientY: 20 }))
        t2Btn.click()
      })
      assert.deepEqual(activated, ['t2', 't2', 't2'])

      // 4. Vertical pull-off (>48px) does not activate
      await settleMenuClose()
      await actRender(() => {
        t2Item.dispatchEvent(
          ptrEvent('pointerdown', { button: 0, pointerId: 13, pointerType: 'mouse', clientX: 220, clientY: 20 }),
        )
        window.dispatchEvent(
          ptrEvent('pointermove', { pointerId: 13, pointerType: 'mouse', clientX: 232, clientY: 20 }),
        )
        window.dispatchEvent(ptrEvent('pointerup', { pointerId: 13, pointerType: 'mouse', clientX: 232, clientY: 90 }))
        t2Btn.click()
      })
      assert.equal(activated.length, 3)

      // 5. Round-trip across midpoint neither reorders nor activates
      await settleMenuClose()
      await actRender(() => {
        t2Item.dispatchEvent(
          ptrEvent('pointerdown', { button: 0, pointerId: 14, pointerType: 'mouse', clientX: 220, clientY: 20 }),
        )
        window.dispatchEvent(
          ptrEvent('pointermove', { pointerId: 14, pointerType: 'mouse', clientX: 290, clientY: 20 }),
        )
        window.dispatchEvent(
          ptrEvent('pointermove', { pointerId: 14, pointerType: 'mouse', clientX: 225, clientY: 20 }),
        )
        window.dispatchEvent(ptrEvent('pointerup', { pointerId: 14, pointerType: 'mouse', clientX: 225, clientY: 20 }))
        t2Btn.click()
      })
      assert.equal(activated.length, 3)
      assert.deepEqual(reordered, [])
    },
  )
})

test('TabStrip keyboard standard: close tabIndex=-1, Delete/Backspace close, overflow vertical nav', async () => {
  const closed: string[] = []
  const items: TabStripItem[] = [
    { key: 'home', label: 'Home', fixed: true },
    { key: 'a', label: 'Tab A' },
    { key: 'b', label: 'Tab B' },
  ]
  await withMountedRoot(
    <TabStrip
      items={items}
      activeKey="a"
      ariaLabel="Workspace tabs"
      onActivate={() => {}}
      onClose={(k) => closed.push(k)}
    />,
    async ({ host }) => {
      const closeBtns = [...host.querySelectorAll<HTMLButtonElement>('.helmx-tab-strip-close')]
      assert.equal(closeBtns.length, 2)
      assert.ok(closeBtns.every((b) => b.tabIndex === -1))

      const tabBtns = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      await actRender(() => tabBtns[0]!.focus())
      await actKey(tabBtns[0]!, 'Delete')
      assert.deepEqual(closed, [])

      await actRender(() => tabBtns[1]!.focus())
      await actKey(tabBtns[1]!, 'Delete')
      await actRender(() => tabBtns[2]!.focus())
      await actKey(tabBtns[2]!, 'Backspace')
      assert.deepEqual(closed, ['a', 'b'])

      await actClick(host.querySelector('.helmx-tab-strip-overflow-btn'))
      const popItems = [...document.body.querySelectorAll<HTMLButtonElement>('.helmx-tab-strip-popover-item')]
      assert.equal(popItems.length, 3)
      await actRender(() => popItems[0]!.focus())
      await actKey(popItems[0]!, 'ArrowDown')
      assert.ok(document.activeElement === popItems[1])
      await actKey(popItems[1]!, 'ArrowDown')
      assert.ok(document.activeElement === popItems[2])
      await actKey(popItems[2]!, 'ArrowUp')
      assert.ok(document.activeElement === popItems[1])
    },
  )
})

test('TabStrip context menu: background hides closeShortcut, (0,0) anchor, focus return, gates', async () => {
  const events: string[] = []
  const items: TabStripItem[] = [
    { key: 'fixed', label: 'Fixed', fixed: true },
    { key: 't1', label: 'Active Tab' },
    { key: 't2', label: 'Background Preview', preview: true },
    { key: 't3', label: 'Last Tab' },
  ]
  const rects: Record<string, [number, number]> = { fixed: [0, 80], t1: [82, 110], t2: [194, 130], t3: [326, 110] }
  const stripEl = (overrides: Partial<Parameters<typeof TabStrip>[0]> = {}) => (
    <TabStrip
      items={items}
      activeKey="t1"
      variant="workspace"
      ariaLabel="Workspace tabs"
      closeShortcut="Alt+W"
      onActivate={(k) => events.push(`activate:${k}`)}
      onReorder={(k, idx) => events.push(`reorder:${k}:${idx}`)}
      onPin={(k) => events.push(`pin:${k}`)}
      onClose={(k) => events.push(`close:${k}`)}
      onCloseOthers={(k) => events.push(`closeOthers:${k}`)}
      onCloseToRight={(k) => events.push(`closeToRight:${k}`)}
      onCloseAll={() => events.push('closeAll')}
      renderMenuItems={(item, closeMenu) => (
        <DropdownMenuItem onSelect={() => { closeMenu(); events.push(`split:${item.key}`) }}>
          Split {item.label}
        </DropdownMenuItem>
      )}
      {...overrides}
    />
  )

  await withMountedRoot(stripEl(), async ({ host, rerender }) => {
    stubTabRects(host, rects, { listWidth: 480, top: 4, height: 32, alsoButtons: true })
    const t1Item = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="t1"]')!
    const t2Item = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="t2"]')!
    const t2Btn = t2Item.querySelector<HTMLButtonElement>('button[role="tab"]')!

    await actEvent(t2Item, ctxEvent({ clientX: 220, clientY: 18 }))
    assert.equal(t2Item.getAttribute('data-context-menu-open'), 'true')
    assert.equal(t1Item.getAttribute('data-context-menu-open'), null)
    assert.deepEqual(menuLabels(), [
      'Split Background Preview', 'Keep Open', 'Close', 'Close Others', 'Close Tabs to the Right', 'Close All',
    ])
    const bgItems = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    assert.ok(bgItems.find((e) => e.textContent?.trim() === 'Close')!.querySelector('.helmx-kbd') === null)

    await actClick(bgItems[0])
    await settleMenuClose()
    assert.deepEqual(events, ['split:t2'])
    assert.equal(t2Item.getAttribute('data-context-menu-open'), null)
    assert.ok(document.activeElement === t2Btn)

    await actEvent(t1Item, ctxEvent({ clientX: 110, clientY: 18 }))
    const activeClose = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (e) => (e.textContent ?? '').includes('Close') && !/Others|Right|All/.test(e.textContent ?? ''),
    )!
    assert.equal(activeClose.querySelector('.helmx-kbd')?.textContent, 'Alt+W')
    await actKey(document.body.querySelector('[role="menu"]')!, 'Escape')
    await settleMenuClose()

    await actRender(() => t2Btn.focus())
    await actEvent(t2Btn, ctxEvent({ clientX: 0, clientY: 0, button: 0, shiftKey: true }))
    const kbAnchor = document.body.querySelector<HTMLElement>('.helmx-context-menu-anchor')!
    assert.equal(kbAnchor.style.getPropertyValue('--helmx-context-x'), '194px')
    assert.equal(kbAnchor.style.getPropertyValue('--helmx-context-y'), '36px')

    await rerender(stripEl({ visible: false }))
    assert.ok(document.body.querySelector('[role="menu"]') === null)
    await settleMenuClose()
    await rerender(stripEl({ visible: true }))
    stubTabRects(host, rects, { listWidth: 480, top: 4, height: 32, alsoButtons: true })

    const t2Again = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="t2"]')!
    await actRender(() => {
      t2Again.dispatchEvent(
        ptrEvent('pointerdown', { button: 0, pointerId: 31, pointerType: 'mouse', clientX: 220, clientY: 18 }),
      )
      window.dispatchEvent(ptrEvent('pointermove', { pointerId: 31, pointerType: 'mouse', clientX: 260, clientY: 18 }))
    })
    assert.equal(host.querySelector('.helmx-tab-strip')?.getAttribute('data-reordering'), 'true')
    const dragCtx = ctxEvent({ clientX: 260, clientY: 18 })
    await actEvent(t2Again, dragCtx)
    assert.equal(dragCtx.defaultPrevented, false)
    assert.ok(document.body.querySelector('[role="menu"]') === null)
    await actRender(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      window.dispatchEvent(ptrEvent('pointerup', { pointerId: 31, pointerType: 'mouse', clientX: 260, clientY: 18 }))
    })

    await rerender(
      stripEl({
        items: [{ key: 'only-fixed', label: 'Only Fixed', fixed: true }],
        activeKey: 'only-fixed',
        onPin: undefined, onClose: undefined, onCloseOthers: undefined,
        onCloseToRight: undefined, onCloseAll: undefined, renderMenuItems: undefined,
      }),
    )
    const soleFixed = host.querySelector<HTMLDivElement>('.helmx-tab-strip-item[data-tab-key="only-fixed"]')!
    const emptyCtx = ctxEvent({ clientX: 40, clientY: 18 })
    await actEvent(soleFixed, emptyCtx)
    assert.equal(emptyCtx.defaultPrevented, false)
    assert.ok(document.body.querySelector('[role="menu"]') === null)
  })
})
