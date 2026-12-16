/** `<TabCountButton>`, `<TabSwitcherDialog>`, `<ScreenFrame>` & `<Screen>` tab-bridge tests. */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import React, { Activity } from 'react'
import { renderToString } from 'react-dom/server'
import { test } from 'vitest'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import {
  Button, DropdownMenuItem, HORIZONTAL_SWIPE_EDGE_GUARD_PX, Screen, ScreenFrame, ScreenHostContext,
  ScreenTopbarNavigationContext, ScreenTopbarTrailingContext, TabCountButton, TabSwitcherDialog, beginHorizontalSwipe, endHorizontalSwipe,
  isHorizontalSwipeExcludedTarget, moveHorizontalSwipe, resolveAdjacentSwipeValue, useHorizontalSwipe,
  useScreenSidebarHosted, useScreenTabHost, useTabSwipe,
  type ScreenBeforeTabCloseHandler, type ScreenTabMetaUpdate, type StatusLightTone, type TabStripItem,
} from '../src/index.js'
import {
  actClick, actEvent, actKey, actPointer, actRender, actType,
  assertExcludesAll, assertIncludesAll, flushMacrotask, mockViewport, withMountedRoot,
} from './helpers/dom-harness.js'

const q = <T extends Element = HTMLElement>(r: ParentNode, s: string) => r.querySelector<T>(s)
const qa = <T extends Element = HTMLElement>(r: ParentNode, s: string) => [...r.querySelectorAll<T>(s)]
const dlg = () => q(document.body, '.helmx-tab-switcher[role="dialog"]')
const hiKey = (r: ParentNode) => q(r, '.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-tab-key')
const rowKeys = (r: ParentNode) => qa(r, '.helmx-tab-switcher-row').map((el) => el.getAttribute('data-tab-key'))
const childCls = (el: Element) => [...el.children].map((c) => c.classList[0])
const noNestedBtns = (r: ParentNode) => { for (const b of qa(r, 'button')) assert.ok(b.querySelector('button') === null) }
const withViewport = async (o: { coarse?: boolean; width?: number }, fn: () => Promise<void>) => {
  const restore = mockViewport(o)
  try { await fn() } finally { restore() }
}
function swipeTouch(target: EventTarget, pts: Array<[number, number]>, t0: number): void {
  const mk = (x: number, y: number) => ({ identifier: 1, clientX: x, clientY: y, target }) as unknown as Touch
  const emit = (type: string, t: Touch[], ct: Touch[], ts: number) => {
    const ev = new TouchEvent(type, { bubbles: true, cancelable: true, touches: t, changedTouches: ct })
    Object.defineProperty(ev, 'timeStamp', { value: ts })
    target.dispatchEvent(ev)
  }
  const s = mk(pts[0]![0], pts[0]![1])
  emit('touchstart', [s], [s], t0)
  for (let i = 1; i < pts.length; i += 1) { const m = mk(pts[i]![0], pts[i]![1]); emit('touchmove', [m], [m], t0 + i * 20) }
  emit('touchend', [], [mk(pts.at(-1)![0], pts.at(-1)![1])], t0 + pts.length * 20)
}

test('TabCountButton SSR and DOM: formatting (0, 1..99, 99+), StatusLight, active state, click', async () => {
  const ssr = renderToString(<TabCountButton count={142} statusTone="working" statusLabel="Background running" active label="Open tabs (142)" />)
  assertIncludesAll(ssr, [
    'helmx-tab-count-btn', 'is-active', 'aria-pressed="true"', 'aria-label="Open tabs (142)"', 'data-count="99+"',
    'data-overflow="true"', 'helmx-tab-count-frame is-overflow', '>99+<', 'helmx-tab-count-status', 'helmx-status-light-working',
  ])
  assertExcludesAll(ssr, ['helmx-sr-only'])

  const ref = React.createRef<HTMLButtonElement>()
  let clicks = 0
  await withMountedRoot(<TabCountButton ref={ref} count={4} label="Switch tabs" title="4 open tabs" onClick={() => { clicks += 1 }} />, async ({ host, rerender }) => {
    const btn = q<HTMLButtonElement>(host, '.helmx-tab-count-btn')!
    assert.ok(btn !== null && ref.current === btn && q(btn, '.helmx-tab-count-status') === null)
    assert.deepEqual([btn.getAttribute('aria-label'), btn.getAttribute('title'), q(btn, '.helmx-tab-count-frame')?.textContent, btn.getAttribute('data-overflow')], ['Switch tabs', '4 open tabs', '4', null])
    await actClick(btn)
    assert.equal(clicks, 1)
    for (const [count, text, ov] of [[-3, '0', null], [99, '99', null], [100, '99+', 'true']] as const) {
      await rerender(<TabCountButton count={count} label="Tabs" />)
      assert.deepEqual([q(host, '.helmx-tab-count-frame')?.textContent, q(host, '.helmx-tab-count-btn')?.getAttribute('data-overflow')], [text, ov])
    }
  })
})

test('TabSwitcherDialog SSR inline renders rows, metadata, headerActions, and header actions menu cleanly', () => {
  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', icon: 'clock', fixed: true },
    { key: 't1', label: 'Draft Spec', icon: 'file-text', preview: true, subtitle: 'docs/spec.md' },
    { key: 't2', label: 'Build Fix', icon: 'message-square', dirty: true, statusTone: 'blocked', statusLabel: 'Needs approval' },
    { key: 't3', label: 'Scratchpad', icon: 'file-text', dirty: true },
  ]
  const html = renderToString(
    <TabSwitcherDialog
      open inline onOpenChange={() => {}} title="Workspace Tabs" items={items} activeKey="t2" onActivate={() => {}} onClose={() => {}} onPin={() => {}}
      headerActions={<Button size="sm" variant="primary">New Topic</Button>}
      menuItems={<DropdownMenuItem onSelect={() => {}}>Close All</DropdownMenuItem>}
    />,
  )
  assertIncludesAll(html, [
    'helmx-tab-switcher', 'Workspace Tabs', 'Draft Spec', 'docs/spec.md', 'is-preview',
    'helmx-tab-switcher-dirty', 'helmx-status-light-blocked', 'New Topic', 'helmx-tab-switcher-more-btn', 'aria-label="Tab actions"',
  ])
  assertExcludesAll(html, ['helmx-tab-switcher-footer', 'helmx-tab-switcher-search', 'Close Recent'])
  assertExcludesAll(renderToString(<TabSwitcherDialog open inline onOpenChange={() => {}} items={items} activeKey="t2" onActivate={() => {}} menuItems={<>{false}{null}</>} />), ['helmx-tab-switcher-more-btn'])

  const host = Object.assign(document.createElement('div'), { innerHTML: html })
  const row = (k: string) => q(host, `.helmx-tab-switcher-row[data-tab-key="${k}"]`)!
  const t2 = row('t2'), t3 = row('t3')
  assert.ok(q(t2, '.helmx-tab-switcher-leading .helmx-status-light') === null && q(t2, '.helmx-tab-switcher-dirty') === null && t2.classList.contains('is-active'))
  assert.ok(q(t2, '.helmx-tab-switcher-item')?.getAttribute('aria-current') === 'true' && q(t2, '.helmx-tab-switcher-item .lucide-check') === null && q(host, '.helmx-tab-switcher-active-mark') === null)
  assert.deepEqual(childCls(q(t2, '.helmx-tab-switcher-trailing')!), ['helmx-status-light'])
  assert.ok(q(t3, '.helmx-tab-switcher-title-line .helmx-tab-switcher-dirty') === null && q(t3, '.helmx-tab-switcher-trailing .helmx-tab-switcher-dirty') !== null)
  assert.ok(q(row('recent'), '.helmx-tab-switcher-row-actions .helmx-tab-switcher-close-placeholder') !== null)
  assert.deepEqual(childCls(row('t1')), ['helmx-tab-switcher-item', 'btn', 'helmx-tab-switcher-row-actions'])
  assert.deepEqual(childCls(t2), ['helmx-tab-switcher-item', 'helmx-tab-switcher-trailing', 'helmx-tab-switcher-row-actions'])
})

test('TabSwitcherDialog DOM: order, scroll, search >= 6, focus, nav, actions, focus return', async () => {
  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', icon: 'clock', fixed: true }, { key: 'a', label: 'Alpha', subtitle: 'notes/alpha.md', preview: true },
    { key: 'b', label: 'Beta', subtitle: 'chat/beta', statusTone: 'working' }, { key: 'c', label: 'Gamma', dirty: true },
    { key: 'd', label: 'Delta' }, { key: 'e', label: 'Epsilon' },
  ]
  const events: string[] = []
  let restoreVp = mockViewport({ coarse: true, width: 390 })
  const tree = (open: boolean) => (
    <>
      <button type="button" className="test-opener-btn">Open Switcher</button>
      <TabSwitcherDialog
        open={open} onOpenChange={(n) => events.push(`openChange:${String(n)}`)} title="Open Tabs" items={items} activeKey="b"
        onActivate={(k) => events.push(`activate:${k}`)} onClose={(k) => events.push(`close:${k}`)} onPin={(k) => events.push(`pin:${k}`)}
        headerActions={<Button size="sm" variant="secondary" onClick={() => events.push('newTopic')}>New Topic</Button>}
        menuItems={<DropdownMenuItem onSelect={() => events.push('reopen')}>Reopen last closed</DropdownMenuItem>}
      />
    </>
  )
  const scrollCalls: Array<{ key: string | null; block: unknown }> = []
  const origScroll = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = function (this: HTMLElement, arg?: boolean | ScrollIntoViewOptions) {
    scrollCalls.push({ key: this.getAttribute('data-tab-key'), block: typeof arg === 'object' && arg !== null ? arg.block : arg })
  }
  try {
    await withMountedRoot(tree(false), async ({ host, rerender }) => {
      const opener = q<HTMLButtonElement>(host, '.test-opener-btn')!
      await actRender(() => opener.focus())
      assert.ok(document.activeElement === opener)
      await rerender(tree(true))
      await flushMacrotask(30)

      const d = dlg()!
      assert.ok(d !== null && scrollCalls.some((c) => c.key === 'b' && c.block === 'center'))
      const search = q<HTMLInputElement>(d, '.helmx-tab-switcher-search input')!
      assert.ok(search !== null && search.type === 'text' && document.activeElement !== search && document.activeElement === d)
      noNestedBtns(d)
      assert.deepEqual(rowKeys(d), ['recent', 'a', 'b', 'c', 'd', 'e'])
      assert.ok(q(d, 'button[aria-label="Close Recent"]') === null)
      await actClick(q(d, 'button[aria-label="Keep Open Alpha"]'))
      await actClick(q(d, 'button[aria-label="Close Alpha"]'))
      assert.deepEqual(events, ['pin:a', 'close:a'])

      const moreBtn = q<HTMLButtonElement>(d, '.helmx-tab-switcher-more-btn')!
      assert.ok(moreBtn !== null && q(d, '.helmx-tab-switcher-footer') === null)
      await actPointer(moreBtn, 'pointerdown', { button: 0 })
      const reopen = q(document.body, '.helmx-tab-switcher-menu [role="menuitem"]')!
      assert.equal(reopen.textContent, 'Reopen last closed')
      await actClick(reopen)
      assert.deepEqual(events, ['pin:a', 'close:a', 'reopen'])

      assert.equal(hiKey(d), 'b')
      for (const [k, exp] of [['ArrowDown', 'c'], ['End', 'e'], ['Home', 'recent']] as const) { await actKey(d, k); assert.equal(hiKey(d), exp) }
      await actKey(d, 'Enter')
      assert.deepEqual(events, ['pin:a', 'close:a', 'reopen', 'activate:recent', 'openChange:false'])
      await rerender(tree(false))
      await flushMacrotask(0)
      assert.ok(document.activeElement === opener)

      restoreVp(); restoreVp = mockViewport({ coarse: false, width: 1280 }); events.length = 0
      await rerender(tree(true))
      const dd = dlg()!, ds = q<HTMLInputElement>(dd, '.helmx-tab-switcher-search input')!
      assert.ok(document.activeElement === ds)
      await actType(ds, 'notes/alpha')
      assert.deepEqual(rowKeys(dd), ['a'])
      await actKey(ds, 'Escape')
      assert.deepEqual([ds.value, events], ['', []])
      await actType(ds, 'zzzz-no-match')
      assert.ok(qa(dd, '.helmx-tab-switcher-row').length === 0 && q(dd, '.empty-state-compact') !== null)
    })
  } finally { HTMLElement.prototype.scrollIntoView = origScroll; restoreVp() }
})

test('TabSwitcherDialog auto-closes on popstate/hashchange, tracks latest onOpenChange, unbinds', async () => {
  const items: TabStripItem[] = [{ key: 'a', label: 'Alpha' }, { key: 'b', label: 'Beta' }]
  const calls: string[] = []
  const mk = (open: boolean, tag: string) => <TabSwitcherDialog open={open} onOpenChange={(n) => calls.push(`${tag}:${n}`)} title="Open Tabs" items={items} activeKey="a" onActivate={() => {}} />
  await withMountedRoot(mk(false, 'closed'), async ({ rerender }) => {
    for (const ev of ['popstate', 'hashchange']) await actEvent(window, new Event(ev))
    assert.deepEqual(calls, [])
    await rerender(mk(true, 'v1'))
    assert.ok(dlg() !== null)
    await rerender(mk(true, 'v2'))
    await actEvent(window, new Event('popstate'))
    assert.deepEqual(calls, ['v2:false'])
    await rerender(mk(true, 'v3'))
    await actEvent(window, new Event('hashchange'))
    assert.deepEqual(calls, ['v2:false', 'v3:false'])
    await rerender(mk(false, 'afterClose'))
    assert.ok(dlg() === null)
    for (const ev of ['popstate', 'hashchange']) await actEvent(window, new Event(ev))
    assert.deepEqual(calls, ['v2:false', 'v3:false'])
  })
})

test('ScreenFrame renders ScreenTopbarNavigationContext leading/trailing around the title', () => {
  const html = renderToString(
    <ScreenTopbarNavigationContext.Provider value={{ leading: <button type="button" aria-label="Back">Back</button>, trailing: <TabCountButton count={2} ariaLabel="2 open tabs" /> }}>
      <ScreenFrame title="Pane"><div>Body</div></ScreenFrame>
    </ScreenTopbarNavigationContext.Provider>,
  )
  assertIncludesAll(html, ['pane-topbar-nav-leading', 'aria-label="Back"', 'aria-label="2 open tabs"'])
  assert.ok(html.indexOf('aria-label="Back"') < html.indexOf('pane-title">Pane</span>'))
  // Split ScreenHost suppresses the legacy primary trailing channel, but navigation trailing still wins.
  const splitHtml = renderToString(
    <ScreenTopbarNavigationContext.Provider value={{ trailing: <TabCountButton count={1} ariaLabel="right tabs" /> }}>
      <ScreenFrame title="Pane" topbarTrailing={null}><div>Body</div></ScreenFrame>
    </ScreenTopbarNavigationContext.Provider>,
  )
  assertIncludesAll(splitHtml, ['aria-label="right tabs"'])
})

test('ScreenFrame renders ScreenTopbarTrailingContext control in .pane-actions and allows explicit suppression', () => {
  const render = (topbarTrailing?: React.ReactNode) => renderToString(
    <ScreenTopbarTrailingContext.Provider value={<TabCountButton count={3} ariaLabel="3 open tabs" />}>
      <ScreenFrame title="Pane" {...(topbarTrailing !== undefined ? { topbarTrailing } : {})}><div>Body</div></ScreenFrame>
    </ScreenTopbarTrailingContext.Provider>,
  )
  assertIncludesAll(render(), ['pane-actions', 'helmx-tab-count-btn', 'aria-label="3 open tabs"'])
  assertExcludesAll(render(null), ['helmx-tab-count-btn', 'pane-actions'])
})

test('Screen tab bridge: useScreenTabHost, tab meta & beforeClose survive <Activity hidden>', async () => {
  assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('useScreenTabHost'))
  const slot = document.createElement('div')
  document.body.appendChild(slot)
  const metaUpdates: ScreenTabMetaUpdate[] = [], guardEvents: Array<'registered' | 'cleared'> = [], claims: Array<{ claimed: boolean; label?: string }> = [], closeCalls: Array<{ force?: boolean } | undefined> = []
  let pinCalls = 0
  const st: { guard: ScreenBeforeTabCloseHandler | null; host: ReturnType<typeof useScreenTabHost> | null; sidebar: boolean } = { guard: null, host: null, sidebar: false }
  function DemoDocScreen(p: { title: string; dirty: boolean; guardEnabled: boolean; guardResult: boolean }) {
    st.host = useScreenTabHost(); st.sidebar = useScreenSidebarHosted().hosted
    return <Screen title="Notes" tabTitle={p.title} tabIcon="file-text" tabTooltip={`docs/${p.title}.md`} tabDirty={p.dirty} onBeforeTabClose={p.guardEnabled ? () => p.guardResult : undefined} sidebar={<div className="demo-sidebar-tree">Tree</div>}><div>{p.title}</div></Screen>
  }
  const renderHost = (o: { mode: 'visible' | 'hidden'; active: boolean; title: string; dirty: boolean; guardEnabled: boolean; guardResult: boolean }) => (
    <ScreenTopbarNavigationContext.Provider value={{ merged: true }}><ScreenHostContext.Provider value={{
      hosted: true, multiDocHosted: true, active: o.active, sidebarSlot: o.active ? slot : null,
      onSidebarClaimChange: (claimed, label) => claims.push({ claimed, label }), onTabMetaChange: (m) => metaUpdates.push(m),
      setBeforeTabClose: (h) => { st.guard = h; guardEvents.push(h !== null ? 'registered' : 'cleared') },
      onPinTab: () => { pinCalls += 1 }, onCloseTab: (c) => closeCalls.push(c),
    }}><Activity mode={o.mode}><DemoDocScreen {...o} /></Activity></ScreenHostContext.Provider></ScreenTopbarNavigationContext.Provider>
  )
  try {
    await withMountedRoot(renderHost({ mode: 'visible', active: true, title: 'Spec', dirty: true, guardEnabled: true, guardResult: false }), async ({ rerender }) => {
      assert.ok(st.host?.hosted && st.host.mergedNavigation && st.host.multiDocHosted && st.host.active && st.sidebar && q(slot, '.demo-sidebar-tree') !== null)
      assert.deepEqual(metaUpdates, [{ title: 'Spec', icon: 'file-text', tooltip: 'docs/Spec.md', dirty: true }])
      assert.deepEqual([guardEvents, await st.guard?.(), claims], [['registered'], false, [{ claimed: true, label: 'Notes' }]])
      st.host?.pinTab?.(); st.host?.closeTab?.({ force: true })
      assert.deepEqual([pinCalls, closeCalls], [1, [{ force: true }]])

      await rerender(renderHost({ mode: 'hidden', active: false, title: 'Spec', dirty: true, guardEnabled: true, guardResult: false }))
      assert.deepEqual([claims.at(-1)?.claimed, metaUpdates.length, guardEvents, await st.guard?.()], [false, 1, ['registered'], false])

      await rerender(renderHost({ mode: 'visible', active: true, title: 'Spec v2', dirty: false, guardEnabled: false, guardResult: true }))
      assert.deepEqual([metaUpdates.at(-1)?.title, metaUpdates.at(-1)?.dirty, st.guard, guardEvents.at(-1)], ['Spec v2', false, null, 'cleared'])
    })
  } finally { slot.remove() }
})

test('<Screen> forwards tabStatusTone/Label, clears via null, updates while hidden in <Activity>', async () => {
  const meta: ScreenTabMetaUpdate[] = []
  let setBg: ((n: { tone: StatusLightTone | null; label?: string }) => void) | null = null
  function LiveStatus() {
    const [s, setS] = React.useState<{ tone: StatusLightTone | null; label?: string }>({ tone: 'working', label: '工作中' })
    setBg = setS
    return <Screen title="Terminal" tabTitle="bash" tabStatusTone={s.tone} tabStatusLabel={s.label}><div>{s.tone ?? 'idle'}</div></Screen>
  }
  const tree = (mode: 'visible' | 'hidden', active: boolean) => (
    <ScreenHostContext.Provider value={{ hosted: true, multiDocHosted: true, active, onTabMetaChange: (m) => meta.push(m) }}>
      <Activity mode={mode}><LiveStatus /></Activity>
    </ScreenHostContext.Provider>
  )
  await withMountedRoot(tree('visible', true), async ({ rerender }) => {
    assert.deepEqual([meta.length, meta[0]?.statusTone, meta[0]?.statusLabel], [1, 'working', '工作中'])
    await rerender(tree('hidden', false))
    assert.equal(meta.length, 1)
    await actRender(() => setBg?.({ tone: 'done', label: '已完成' }))
    assert.deepEqual([meta.at(-1)?.statusTone, meta.at(-1)?.statusLabel], ['done', '已完成'])
    await actRender(() => setBg?.({ tone: null, label: undefined }))
    assert.deepEqual([meta.at(-1)?.statusTone, meta.at(-1)?.statusLabel], [null, undefined])
    await rerender(tree('visible', true))
    assert.equal(meta.at(-1)?.statusTone, null)
  })
})

test('TabSwitcherDialog semantic groups: threshold, subtitles, group actions, search, nav', async () => {
  const events: string[] = []
  const items: TabStripItem[] = [
    { key: 'c/1', label: 'Chat One', icon: 'message-square', subtitle: 'Assistant' }, { key: 'c/2', label: 'Chat Two', icon: 'message-square', subtitle: 'Coder' },
    { key: 'n/1', label: 'arch.md', icon: 'file-text', subtitle: 'Notes · docs' }, { key: 'n/2', label: 'plan.md', icon: 'file-text', subtitle: 'Notes · docs' },
    { key: 's/1', label: 'Models', icon: 'key' },
  ]
  const groups = [
    { id: 'conversations', label: 'Conversations', icon: 'message-square' as const, itemKeys: ['c/1', 'c/2'], onCloseGroup: () => events.push('closeGroup:conversations') },
    { id: 'notes', label: 'Notes', icon: 'book-open' as const, itemKeys: ['n/1', 'n/2'], directoryLabel: 'Directory', onOpenDirectory: () => events.push('dir:notes'), onCloseGroup: () => events.push('closeGroup:notes') },
    { id: 'settings', label: 'Settings', icon: 'settings' as const, itemKeys: ['s/1'], onCloseGroup: () => events.push('closeGroup:settings') },
  ]
  const base = { open: true, inline: true, activeKey: 'c/1', groups, groupThreshold: 4, onOpenChange: (n: boolean) => events.push(`open:${n}`), onActivate: (k: string) => events.push(`activate:${k}`), onClose: (k: string) => events.push(`close:${k}`) }
  await withMountedRoot(<TabSwitcherDialog {...base} items={items.slice(0, 3)} />, async ({ host, rerender }) => {
    assert.equal(qa(host, '.helmx-tab-switcher-group-header').length, 0)
    await rerender(<TabSwitcherDialog {...base} items={items} searchThreshold={5} getGroupedItemSubtitle={(it) => (it.key.startsWith('n/') ? 'docs' : it.subtitle)} />)
    assert.deepEqual(qa(host, '.helmx-tab-switcher-group').map((el) => el.getAttribute('data-group-id')), ['conversations', 'notes', 'settings'])
    assert.equal(q(host, '[data-tab-key="n/1"] .helmx-tab-switcher-subtitle')?.textContent, 'docs')
    assert.ok(q(host, '[data-group-id="conversations"] .helmx-tab-switcher-group-close') !== null && q(host, '[data-group-id="notes"] .helmx-tab-switcher-group-close') !== null && q(host, '[data-group-id="settings"] .helmx-tab-switcher-group-close') === null)

    await actClick(q(host, '[data-group-id="notes"] .helmx-tab-switcher-group-close'))
    assert.deepEqual(events, ['closeGroup:notes'])
    events.length = 0
    const dirBtn = q<HTMLButtonElement>(host, '[data-group-id="notes"] .helmx-tab-switcher-group-dir-btn')!
    assert.equal(dirBtn.textContent?.trim(), 'Directory')
    await actClick(dirBtn)
    assert.deepEqual(events, ['dir:notes', 'open:false'])

    events.length = 0
    const content = q(host, '.helmx-tab-switcher')!
    await actKey(content, 'ArrowDown'); await actKey(content, 'ArrowDown'); await actKey(content, 'Enter')
    assert.deepEqual(events, ['activate:n/1', 'open:false'])
    await actType(q<HTMLInputElement>(host, '.helmx-tab-switcher-search input'), 'md')
    assert.equal(qa(host, '.helmx-tab-switcher-group-close').length, 0)
  })
})

test('TabSwitcherDialog forwards portalContainer and onCloseAutoFocus to Radix dialog', async () => {
  const target = Object.assign(document.createElement('div'), { className: 'custom-portal-shell' })
  document.body.appendChild(target)
  let calls = 0
  const mk = (open: boolean) => <TabSwitcherDialog open={open} onOpenChange={() => {}} portalContainer={target} onCloseAutoFocus={(ev) => { ev.preventDefault(); calls += 1 }} items={[{ key: 'c/1', label: 'Topic 1' }]} activeKey="c/1" onActivate={() => {}} />
  try {
    await withMountedRoot(mk(true), async ({ rerender }) => {
      assert.ok(q(target, '.helmx-tab-switcher') !== null)
      await rerender(mk(false))
      await flushMacrotask(0)
      assert.ok(calls >= 1)
    })
  } finally { target.remove() }
})

test('TabSwitcherDialog keyboard: unified Enter, Delete/Backspace close, combobox activeDesc', () =>
  withViewport({ coarse: false, width: 1280 }, async () => {
    const activated: string[] = [], closed: string[] = []
    const items: TabStripItem[] = [
      { key: 'home', label: 'Home', fixed: true },
      ...['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'].map((label, i) => ({ key: `t${i + 1}`, label })),
    ]
    await withMountedRoot(<TabSwitcherDialog open onOpenChange={() => {}} items={items} activeKey="t1" onActivate={(k) => activated.push(k)} onClose={(k) => closed.push(k)} />, async () => {
      const d = dlg()!, search = q<HTMLInputElement>(d, '.helmx-tab-switcher-search input')!
      const descKey = () => document.getElementById(search.getAttribute('aria-activedescendant') ?? '')?.getAttribute('data-tab-key')
      assert.deepEqual([search.getAttribute('role'), descKey()], ['combobox', 't1'])
      await actKey(search, 'ArrowDown')
      assert.equal(descKey(), 't2')
      await actKey(search, 'Delete')
      assert.deepEqual(closed, ['t2'])
      await actKey(search, 'Home'); await actKey(search, 'Backspace')
      assert.deepEqual(closed, ['t2'])
      for (let i = 0; i < 3; i += 1) await actKey(search, 'ArrowDown')
      const firstBtn = q<HTMLButtonElement>(d, '.helmx-tab-switcher-item')!
      await actRender(() => firstBtn.focus())
      await actKey(firstBtn, 'Enter')
      assert.deepEqual(activated, ['t3'])
    })
  }),
)

test('horizontal swipe primitives are exported in UI_SHARED_EXPORTS and TabSwitcherDialog switches modes by swipe', async () => {
  const shared = UI_SHARED_EXPORTS as readonly string[]
  assert.ok(typeof useHorizontalSwipe === 'function' && typeof useTabSwipe === 'function' && shared.includes('useHorizontalSwipe') && shared.includes('useTabSwipe'))
  for (const [cur, dir, exp] of [['tabs', 'left', 'activity'], ['tabs', 'right', null], ['activity', 'right', 'tabs'], ['activity', 'left', null]] as const) {
    assert.equal(resolveAdjacentSwipeValue(['tabs', 'activity'], cur, dir), exp)
  }
  assert.equal(beginHorizontalSwipe({ x: HORIZONTAL_SWIPE_EDGE_GUARD_PX - 1, y: 200, timeMs: 0, viewportWidth: 390, canSwipeLeft: true, canSwipeRight: true }), null)
  let sess = moveHorizontalSwipe(beginHorizontalSwipe({ x: 260, y: 200, timeMs: 0, viewportWidth: 390, canSwipeLeft: true, canSwipeRight: false })!, { x: 240, y: 202, timeMs: 30 })
  assert.deepEqual([sess.phase, sess.direction], ['locked', 'left'])
  assert.equal(endHorizontalSwipe(sess, { x: 200, y: 203, timeMs: 90, hasNonCollapsedSelection: false }), 'left')
  assert.equal(endHorizontalSwipe(sess, { x: 200, y: 203, timeMs: 90, hasNonCollapsedSelection: true }), null)

  const boundary = document.createElement('div'), ignored = document.createElement('div'), child = document.createElement('span')
  ignored.setAttribute('data-swipe-ignore', 'true'); ignored.appendChild(child); boundary.appendChild(ignored)
  assert.equal(isHorizontalSwipeExcludedTarget(child, boundary), true)

  await withViewport({ coarse: true, width: 390 }, async () => {
    function ModeHarness({ swipeModes = true }: { swipeModes?: boolean }) {
      const [mode, setMode] = React.useState<'tabs' | 'activity'>('tabs')
      return (
        <TabSwitcherDialog
          open inline onOpenChange={() => {}} activeMode={mode} onModeChange={(n) => setMode(n as 'tabs' | 'activity')} swipeModes={swipeModes}
          modes={[{ id: 'tabs', label: 'Tabs', count: 1 }, { id: 'activity', label: 'Activity', count: 2 }]}
          customBody={mode === 'activity' ? <div data-testid="activity-body">Activity Body</div> : undefined}
          items={[{ key: 'c/1', label: 'Topic 1' }]} activeKey="c/1" onActivate={() => {}}
        />
      )
    }
    await withMountedRoot(<ModeHarness />, async ({ host, rerender }) => {
      const body = q(host, '.helmx-tab-switcher-body')!
      assert.ok(q(host, '[data-testid="activity-body"]') === null)
      await actRender(() => swipeTouch(body, [[280, 260], [258, 261], [200, 262]], 100))
      const actBody = q(host, '[data-testid="activity-body"]')!
      assert.ok(actBody !== null)
      await actRender(() => swipeTouch(actBody, [[110, 260], [134, 261], [190, 262]], 300))
      assert.ok(q(host, '[data-testid="activity-body"]') === null)
      await rerender(<ModeHarness swipeModes={false} />)
      await actRender(() => swipeTouch(body, [[280, 260], [258, 261], [200, 262]], 500))
      assert.ok(q(host, '[data-testid="activity-body"]') === null)
    })
  })
})
