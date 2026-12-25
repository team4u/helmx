import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import * as React from 'react'
import { actKey, actRender, flushMacrotask, makeRect, mustQuery, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import {
  CardGrid, Dialog, DialogContent, DialogPortal, DialogTitle, List, ListRow, SelectCard, Switch,
  useArrowItemNavigation, useListKeyboardNav,
} from '../src/index.js'
import { applyRovingTabIndex, resolveGridNavigationNeighbor } from '../src/primitives/roving-nav.js'

afterEach(() => resetHappyDom())

const rect = (left: number, top: number, width = 100, height = 40) => makeRect({ left, top, width, height })
const bindRects = (els: HTMLElement[], rects: DOMRect[]) => els.forEach((el, i) => { el.getBoundingClientRect = () => rects[i]! })
const noop = () => {}

function RovingList({ items, orientation = 'vertical' }: { items: Array<{ id: string; disabled?: boolean; current?: boolean }>; orientation?: 'vertical' | 'grid' }) {
  const nav = useArrowItemNavigation<HTMLDivElement>({ itemSelector: '.item', orientation, roving: true })
  return (
    <div ref={nav.containerRef} className="list" data-testid="list" onFocusCapture={nav.onFocusCapture} onKeyDown={nav.onKeyDown}>
      {items.map((it) => (
        <div key={it.id} className="row">
          <button type="button" className="item" disabled={it.disabled} aria-current={it.current ? 'page' : undefined}>{it.id}</button>
          <input type="checkbox" className="sibling" aria-label={`toggle ${it.id}`} />
        </div>
      ))}
    </div>
  )
}

test('useArrowItemNavigation: vertical roving, clamping, Home/End, disabled skip, and grid spatial nav', async () => {
  await withMountedRoot(<RovingList items={[{ id: 'a' }, { id: 'b', current: true }, { id: 'c', disabled: true }, { id: 'd' }]} />, async ({ host }) => {
    const [a, b, , d] = [...host.querySelectorAll<HTMLButtonElement>('.item')] as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement, HTMLButtonElement]
    assert.deepEqual([a.tabIndex, b.tabIndex, d.tabIndex], [-1, 0, -1])
    await actRender(() => b.focus())
    assert.ok(document.activeElement === b && (await actKey(b, 'ArrowDown')).defaultPrevented)
    assert.ok(document.activeElement === d && d.tabIndex === 0 && b.tabIndex === -1)
    await actKey(d, 'ArrowDown'); assert.ok(document.activeElement === d)
    assert.ok(!(await actKey(d, 'ArrowUp', { altKey: true })).defaultPrevented && !(await actKey(d, 'ArrowUp', { isComposing: true })).defaultPrevented)
    assert.ok(!(await actKey(mustQuery(host, '.sibling'), 'ArrowDown')).defaultPrevented && document.activeElement === d)
    await actRender(() => d.focus())
    for (const [el, k, to] of [[d, 'ArrowUp', b], [b, 'Home', a], [b, 'Home', a], [a, 'End', d]] as const) {
      await actKey(el, k); assert.ok(document.activeElement === to)
    }
    await actRender(() => a.focus())
    assert.ok(!(await actKey(a, 'ArrowUp')).defaultPrevented && document.activeElement === a)
  })

  await withMountedRoot(<RovingList orientation="grid" items={[{ id: 'tl' }, { id: 'tr' }, { id: 'bl' }, { id: 'br' }]} />, async ({ host }) => {
    const items = [...host.querySelectorAll<HTMLButtonElement>('.item')]
    bindRects(items, [rect(0, 0), rect(120, 0), rect(0, 60), rect(120, 60, 100, 80)])
    const [tl, tr, bl, br] = items as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement, HTMLButtonElement]
    await actRender(() => tl.focus())
    for (const [from, k, to] of [[tl, 'ArrowRight', tr], [tr, 'ArrowDown', br], [br, 'ArrowLeft', bl], [bl, 'ArrowUp', tl]] as const) {
      await actKey(from, k); assert.ok(document.activeElement === to)
    }
    assert.ok(!(await actKey(tl, 'ArrowUp')).defaultPrevented && document.activeElement === tl)
    assert.ok(resolveGridNavigationNeighbor(
      [{ element: tl, ...rect(0, 0) }, { element: tr, ...rect(120, 0) }, { element: bl, ...rect(0, 60) }, { element: br, ...rect(120, 60, 100, 160) }],
      { element: tr, ...rect(120, 0) }, 'ArrowDown',
    ) === br)
  })
})

test('applyRovingTabIndex, CardGrid, List, horizontal [hidden] skip, and useListKeyboardNav', async () => {
  await withMountedRoot(
    <div><button className="i" aria-current="page">x</button><button className="i">y</button><button className="i">z</button></div>,
    ({ host }) => {
      const [x, y, z] = [...host.querySelectorAll<HTMLButtonElement>('.i')] as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement]
      assert.ok(applyRovingTabIndex([x, y, z]) === x); assert.deepEqual([x.tabIndex, y.tabIndex, z.tabIndex], [0, -1, -1])
      assert.ok(applyRovingTabIndex([x, y, z], z) === z); assert.deepEqual([z.tabIndex, x.tabIndex], [0, -1]); assert.ok(applyRovingTabIndex([x, y, z]) === x)
      x.removeAttribute('aria-current')
      assert.ok(applyRovingTabIndex([x, y, z], y) === y && applyRovingTabIndex([x, y, z]) === y && applyRovingTabIndex([]) === null)
    },
  )

  await withMountedRoot(
    <CardGrid minWidth="sm">
      {['one', 'two', 'three'].map((id) => <SelectCard key={id} title={id} onSelect={noop} actions={<button type="button" className="extra">act</button>} />)}
    </CardGrid>,
    async ({ host }) => {
      const triggers = [...host.querySelectorAll<HTMLButtonElement>('.helmx-select-card-trigger')]
      const actions = [...host.querySelectorAll<HTMLButtonElement>('.extra')]
      assert.deepEqual([triggers.length, actions.length], [3, 3])
      bindRects(triggers, [rect(0, 0), rect(120, 0), rect(120, 60)])
      assert.deepEqual([triggers[0]!.tabIndex, triggers[1]!.tabIndex, triggers[2]!.tabIndex], [0, -1, -1]); assert.ok(actions.every((b) => b.tabIndex === -1))

      await actRender(() => triggers[0]!.focus())
      await actKey(triggers[0]!, 'ArrowRight'); assert.ok(document.activeElement === actions[0])
      await actKey(actions[0]!, 'ArrowLeft'); assert.ok(document.activeElement === triggers[0])
      await actKey(triggers[0]!, 'ArrowRight'); await actKey(actions[0]!, 'ArrowRight')
      assert.ok(document.activeElement === triggers[1]); assert.deepEqual([triggers[1]!.tabIndex, triggers[0]!.tabIndex], [0, -1])
      await actKey(triggers[1]!, 'ArrowDown'); assert.ok(document.activeElement === triggers[2])
      await actKey(triggers[2]!, 'ArrowUp'); assert.ok(document.activeElement === triggers[1])
      assert.ok(!(await actKey(triggers[1]!, 'ArrowDown', { shiftKey: true })).defaultPrevented && document.activeElement === triggers[1])
    },
  )

  const observedAtParent: string[] = []
  await withMountedRoot(
    <div onKeyDown={(ev) => observedAtParent.push(ev.key)}>
      <List label="Rules">
        <ListRow title="Rule 1" onSelect={noop} trailing={<Switch checked onChange={noop} aria-label="Enable Rule 1" />} actions={<button type="button" className="row-del">Delete 1</button>} />
        <ListRow title="Rule 2" selected onSelect={noop} actions={<button type="button" className="row-del">Delete 2</button>} />
      </List>
    </div>,
    async ({ host }) => {
      const triggers = [...host.querySelectorAll<HTMLButtonElement>('.helmx-list-row-trigger')]
      const switchBtn = mustQuery<HTMLButtonElement>(host, '[role="switch"]')
      const delBtns = [...host.querySelectorAll<HTMLButtonElement>('.row-del')]
      assert.ok(triggers[1]!.tabIndex === 0 && triggers[0]!.tabIndex === -1 && switchBtn.tabIndex === -1 && delBtns.every((b) => b.tabIndex === -1))
      await actRender(() => triggers[0]!.focus())
      for (const [el, k, next] of [[triggers[0]!, 'ArrowRight', switchBtn], [switchBtn, 'ArrowRight', delBtns[0]!], [delBtns[0]!, 'ArrowDown', triggers[1]!], [triggers[1]!, 'ArrowRight', delBtns[1]!], [delBtns[1]!, 'ArrowLeft', triggers[1]!]] as const) {
        await actKey(el, k); assert.ok(document.activeElement === next)
      }
      observedAtParent.length = 0; await actKey(delBtns[1]!, 'k', { metaKey: true }); assert.deepEqual(observedAtParent, ['k'])
    },
  )

  function HorizontalBar() {
    const nav = useArrowItemNavigation<HTMLDivElement>({ itemSelector: '.tool-btn', orientation: 'horizontal', roving: true })
    return React.createElement(
      'div',
      { ref: nav.containerRef, role: 'toolbar', onKeyDown: nav.onKeyDown, onFocusCapture: nav.onFocusCapture },
      React.createElement('button', { type: 'button', className: 'tool-btn' }, 'One'),
      React.createElement('button', { type: 'button', className: 'tool-btn', hidden: true }, 'Hidden'),
      React.createElement('button', { type: 'button', className: 'tool-btn', 'aria-selected': 'true' }, 'Two'),
      React.createElement('button', { type: 'button', className: 'tool-btn' }, 'Three'),
    )
  }
  await withMountedRoot(<HorizontalBar />, async ({ host }) => {
    const btns = [...host.querySelectorAll<HTMLButtonElement>('.tool-btn')]
    assert.ok(btns[2]!.tabIndex === 0 && btns[0]!.tabIndex === -1 && btns[3]!.tabIndex === -1)
    await actRender(() => btns[0]!.focus())
    for (const [el, k, next] of [[btns[0]!, 'ArrowRight', btns[2]!], [btns[2]!, 'ArrowRight', btns[3]!], [btns[3]!, 'ArrowLeft', btns[2]!]] as const) {
      await actKey(el, k); assert.ok(document.activeElement === next)
    }
  })

  const selected: number[] = []
  let latestNav: ReturnType<typeof useListKeyboardNav> | null = null
  function ListNavHarness() {
    latestNav = useListKeyboardNav({ count: 4, initialIndex: 0, isDisabled: (i) => i === 1 || i === 3, onSelect: (i) => selected.push(i) })
    return <div data-active={latestNav.activeIndex} />
  }
  const makeEv = (init: Partial<Parameters<ReturnType<typeof useListKeyboardNav>['onKeyDown']>[0]>) => {
    let prevented = Boolean(init.defaultPrevented)
    return { key: 'ArrowDown', ...init, get defaultPrevented() { return prevented }, preventDefault() { prevented = true } }
  }
  await withMountedRoot(<ListNavHarness />, async () => {
    await actRender(() => { for (const init of [{ shiftKey: true }, { ctrlKey: true }, { defaultPrevented: true }]) latestNav!.onKeyDown(makeEv(init)) })
    assert.equal(latestNav!.activeIndex, 0)
    await actRender(() => latestNav!.onKeyDown(makeEv({ key: 'ArrowDown' }))); assert.equal(latestNav!.activeIndex, 2)
    await actRender(() => latestNav!.onKeyDown(makeEv({ key: 'End' }))); assert.equal(latestNav!.activeIndex, 2)
    await actRender(() => latestNav!.onKeyDown(makeEv({ key: 'Enter' }))); assert.deepEqual(selected, [2])
  })
})

test('DialogContent focus return: unmounted trigger fallback, trigger-less opener, and passive scroll region', async () => {
  const dlg = (open: boolean, title: string, extra?: React.ReactNode, onCloseAutoFocus?: (ev: Event) => void) => (
    <Dialog open={open} onOpenChange={noop}>
      <DialogPortal><DialogContent className="helmx-modal" onCloseAutoFocus={onCloseAutoFocus}><DialogTitle>{title}</DialogTitle>{extra}</DialogContent></DialogPortal>
    </Dialog>
  )
  const mkFallback = (open: boolean, showA: boolean, showB: boolean) => (
    <main id="helmx-main" tabIndex={-1}>
      <div role="list">{showA && <button type="button" className="row-a">A</button>}{showB && <button type="button" className="row-b">B</button>}</div>
      {dlg(open, 'Delete item')}
    </main>
  )
  await withMountedRoot(mkFallback(false, true, true), async ({ host, rerender }) => {
    await actRender(() => mustQuery<HTMLButtonElement>(host, '.row-a').focus())
    await rerender(mkFallback(true, true, true)); await rerender(mkFallback(false, false, true)); await flushMacrotask(20)
    const rowB = mustQuery<HTMLButtonElement>(host, '.row-b')
    assert.ok(document.activeElement === rowB)
    await actRender(() => rowB.focus())
    await rerender(mkFallback(true, false, true)); await rerender(mkFallback(false, false, false)); await flushMacrotask(20)
    assert.ok(document.activeElement === host.querySelector('main#helmx-main'))
  })

  const mkOpener = (open: boolean, onCloseAutoFocus?: (ev: Event) => void) => (
    <div><button type="button" className="opener">Open</button><button type="button" className="other">Other</button>{dlg(open, 'Details', <button type="button" className="inside">Inside</button>, onCloseAutoFocus)}</div>
  )
  await withMountedRoot(mkOpener(false), async ({ host, rerender }) => {
    const [opener, other] = [mustQuery<HTMLButtonElement>(host, '.opener'), mustQuery<HTMLButtonElement>(host, '.other')]
    await actRender(() => opener.focus()); assert.ok(document.activeElement === opener)
    await rerender(mkOpener(true)); assert.ok(document.activeElement === mustQuery(host.ownerDocument, '[role="dialog"]'))
    await rerender(mkOpener(false)); await flushMacrotask(20); assert.ok(document.activeElement === opener)
    const preventToOther = (ev: Event) => { ev.preventDefault(); other.focus() }
    await actRender(() => other.focus())
    await rerender(mkOpener(true, preventToOther)); await rerender(mkOpener(false, preventToOther)); await flushMacrotask(20)
    assert.ok(document.activeElement === other)
  })

  const mkPassive = (open: boolean) => (
    <main id="helmx-main" tabIndex={-1}>
      <div className="helmx-primary-pane" data-helmx-panel="primary" tabIndex={-1}>
        <div className="timeline-scroll" role="region" tabIndex={0} aria-label="Conversation">Hello</div>
      </div>
      {dlg(open, 'Omnibox', <input type="text" className="search-input" />)}
    </main>
  )
  await withMountedRoot(mkPassive(false), async ({ host, rerender }) => {
    const [pane, scrollRegion] = [mustQuery<HTMLElement>(host, '.helmx-primary-pane'), mustQuery<HTMLElement>(host, '.timeline-scroll')]
    let focusVisible = false
    const origMatches = scrollRegion.matches.bind(scrollRegion)
    vi.spyOn(scrollRegion, 'matches').mockImplementation((sel) => sel === ':focus-visible' ? focusVisible : origMatches(sel))
    for (const [visible, expected] of [[false, pane], [true, scrollRegion]] as const) {
      focusVisible = visible
      await actRender(() => scrollRegion.focus()); assert.ok(document.activeElement === scrollRegion)
      await rerender(mkPassive(true)); await rerender(mkPassive(false)); await flushMacrotask(20)
      assert.ok(document.activeElement === expected)
    }
  })
})
