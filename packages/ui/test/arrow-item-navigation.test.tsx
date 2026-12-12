/**
 * `useArrowItemNavigation` + roving tabindex + dialog focus return contracts:
 * vertical/horizontal/grid arrow nav, roving tabIndex, CardGrid/List built-in nav,
 * `useListKeyboardNav`, and `DialogContent` trigger-less / unmounted / passive-region focus return.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import {
  actRender,
  flushMacrotask,
  resetHappyDom,
  withMountedRoot,
} from './helpers/dom-harness.js'
import {
  CardGrid,
  Dialog,
  DialogContent,
  DialogPortal,
  DialogTitle,
  List,
  ListRow,
  SelectCard,
  Switch,
  useArrowItemNavigation,
  useListKeyboardNav,
} from '../src/index.js'
import {
  applyRovingTabIndex,
  resolveGridNavigationNeighbor,
} from '../src/primitives/use-arrow-item-navigation.js'

const e = React.createElement

afterEach(() => {
  resetHappyDom()
})

const tabIndexOf = (el: HTMLElement): number => el.tabIndex
const rect = (left: number, top: number, width = 100, height = 40) => ({ left, top, width, height })

async function key(el: Element, init: KeyboardEventInit): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  await actRender(() => {
    el.dispatchEvent(event)
  })
  return event
}

function RovingList({
  items,
  orientation = 'vertical',
}: {
  items: Array<{ id: string; disabled?: boolean; current?: boolean }>
  orientation?: 'vertical' | 'grid'
}): React.ReactElement {
  const nav = useArrowItemNavigation<HTMLDivElement>({ itemSelector: '.item', orientation, roving: true })
  return e(
    'div',
    {
      ref: nav.containerRef,
      className: 'list',
      'data-testid': 'list',
      onFocusCapture: nav.onFocusCapture,
      onKeyDown: nav.onKeyDown,
    },
    items.map((item) =>
      e(
        'div',
        { key: item.id, className: 'row' },
        e(
          'button',
          {
            type: 'button',
            className: 'item',
            disabled: item.disabled,
            'aria-current': item.current ? 'page' : undefined,
          },
          item.id,
        ),
        e('input', { type: 'checkbox', className: 'sibling', 'aria-label': `toggle ${item.id}` }),
      ),
    ),
  )
}

test('useArrowItemNavigation: vertical roving walks DOM order, clamps ends, Home/End, skips disabled', async () => {
  await withMountedRoot(
    e(RovingList, {
      items: [{ id: 'a' }, { id: 'b', current: true }, { id: 'c', disabled: true }, { id: 'd' }],
    }),
    async ({ host }) => {
      const [a, b, , d] = Array.from(host.querySelectorAll<HTMLButtonElement>('.item')) as [
        HTMLButtonElement,
        HTMLButtonElement,
        HTMLButtonElement,
        HTMLButtonElement,
      ]
      assert.ok(tabIndexOf(b) === 0 && tabIndexOf(a) === -1 && tabIndexOf(d) === -1)

      await actRender(() => b.focus())
      assert.ok(document.activeElement === b)
      assert.ok((await key(b, { key: 'ArrowDown' })).defaultPrevented === true)
      assert.ok(document.activeElement === d, 'ArrowDown skips disabled row c')
      assert.ok(tabIndexOf(d) === 0 && tabIndexOf(b) === -1)

      await key(d, { key: 'ArrowDown' })
      assert.ok(document.activeElement === d, 'no wrap at the end')

      assert.ok((await key(d, { key: 'ArrowUp', altKey: true })).defaultPrevented === false)
      assert.ok(document.activeElement === d)
      assert.ok((await key(d, { key: 'ArrowUp', isComposing: true })).defaultPrevented === false)
      assert.ok(document.activeElement === d)
      const sibling = host.querySelector<HTMLInputElement>('.sibling')!
      assert.ok((await key(sibling, { key: 'ArrowDown' })).defaultPrevented === false)
      assert.ok(document.activeElement === d)

      await actRender(() => d.focus())
      await key(d, { key: 'ArrowUp' })
      assert.ok(document.activeElement === b)

      await key(b, { key: 'Home' })
      assert.ok(document.activeElement === a)
      await key(b, { key: 'Home' })
      assert.ok(document.activeElement === a)
      await key(a, { key: 'End' })
      assert.ok(document.activeElement === d)

      await actRender(() => a.focus())
      assert.ok((await key(a, { key: 'ArrowUp' })).defaultPrevented === false)
      assert.ok(document.activeElement === a)
    },
  )
})

test('useArrowItemNavigation: grid mode picks the spatially nearest item for all four arrows', async () => {
  await withMountedRoot(
    e(RovingList, { orientation: 'grid', items: [{ id: 'tl' }, { id: 'tr' }, { id: 'bl' }, { id: 'br' }] }),
    async ({ host }) => {
      const items = Array.from(host.querySelectorAll<HTMLButtonElement>('.item'))
      const rects = [rect(0, 0), rect(120, 0), rect(0, 60), rect(120, 60, 100, 80)]
      items.forEach((item, index) => {
        item.getBoundingClientRect = () => rects[index]! as DOMRect
      })
      const [tl, tr, bl, br] = items as [
        HTMLButtonElement,
        HTMLButtonElement,
        HTMLButtonElement,
        HTMLButtonElement,
      ]

      await actRender(() => tl.focus())
      await key(tl, { key: 'ArrowRight' })
      assert.ok(document.activeElement === tr)
      await key(tr, { key: 'ArrowDown' })
      assert.ok(document.activeElement === br)
      await key(br, { key: 'ArrowLeft' })
      assert.ok(document.activeElement === bl)
      await key(bl, { key: 'ArrowUp' })
      assert.ok(document.activeElement === tl)
      assert.ok((await key(tl, { key: 'ArrowUp' })).defaultPrevented === false)
      assert.ok(document.activeElement === tl)

      const neighbour = resolveGridNavigationNeighbor(
        [
          { element: tl, ...rect(0, 0) },
          { element: tr, ...rect(120, 0) },
          { element: bl, ...rect(0, 60) },
          { element: br, ...rect(120, 60, 100, 160) },
        ],
        { element: tr, ...rect(120, 0) },
        'ArrowDown',
      )
      assert.ok(neighbour === br)
    },
  )
})

test('applyRovingTabIndex: preferred wins, then aria-current, then previous stop, then first item', async () => {
  await withMountedRoot(
    e('div', null, [
      e('button', { key: 'x', className: 'i', 'aria-current': 'page' }, 'x'),
      e('button', { key: 'y', className: 'i' }, 'y'),
      e('button', { key: 'z', className: 'i' }, 'z'),
    ]),
    ({ host }) => {
      const [x, y, z] = Array.from(host.querySelectorAll<HTMLButtonElement>('.i')) as [
        HTMLButtonElement,
        HTMLButtonElement,
        HTMLButtonElement,
      ]
      assert.ok(applyRovingTabIndex([x, y, z]) === x)
      assert.ok(tabIndexOf(x) === 0 && tabIndexOf(y) === -1 && tabIndexOf(z) === -1)
      assert.ok(applyRovingTabIndex([x, y, z], z) === z)
      assert.ok(tabIndexOf(z) === 0 && tabIndexOf(x) === -1)
      assert.ok(applyRovingTabIndex([x, y, z]) === x)
      x.removeAttribute('aria-current')
      assert.ok(applyRovingTabIndex([x, y, z], y) === y)
      assert.ok(applyRovingTabIndex([x, y, z]) === y)
      assert.ok(applyRovingTabIndex([]) === null)
    },
  )
})

test('CardGrid: roving tabindex + SelectCard actions + spatial grid nav + Shift+Arrow opt-out', async () => {
  await withMountedRoot(
    e(
      CardGrid,
      { minWidth: 'sm' },
      ['one', 'two', 'three'].map((id) =>
        e(SelectCard, {
          key: id,
          title: id,
          onSelect: () => undefined,
          actions: e('button', { type: 'button', className: 'extra' }, 'act'),
        }),
      ),
    ),
    async ({ host }) => {
      const triggers = Array.from(host.querySelectorAll<HTMLButtonElement>('.helmx-select-card-trigger'))
      const actions = Array.from(host.querySelectorAll<HTMLButtonElement>('.extra'))
      assert.ok(triggers.length === 3 && actions.length === 3)
      const rects = [rect(0, 0), rect(120, 0), rect(120, 60)]
      triggers.forEach((item, index) => {
        item.getBoundingClientRect = () => rects[index]! as DOMRect
      })

      assert.ok(tabIndexOf(triggers[0]!) === 0 && tabIndexOf(triggers[1]!) === -1 && tabIndexOf(triggers[2]!) === -1)
      assert.ok(actions.every((btn) => tabIndexOf(btn) === -1))

      await actRender(() => triggers[0]!.focus())
      await key(triggers[0]!, { key: 'ArrowRight' })
      assert.ok(document.activeElement === actions[0])
      await key(actions[0]!, { key: 'ArrowLeft' })
      assert.ok(document.activeElement === triggers[0])
      await key(triggers[0]!, { key: 'ArrowRight' })
      await key(actions[0]!, { key: 'ArrowRight' })
      assert.ok(document.activeElement === triggers[1])
      assert.ok(tabIndexOf(triggers[1]!) === 0 && tabIndexOf(triggers[0]!) === -1)
      await key(triggers[1]!, { key: 'ArrowDown' })
      assert.ok(document.activeElement === triggers[2])
      await key(triggers[2]!, { key: 'ArrowUp' })
      assert.ok(document.activeElement === triggers[1])

      assert.equal((await key(triggers[1]!, { key: 'ArrowDown', shiftKey: true })).defaultPrevented, false)
      assert.ok(document.activeElement === triggers[1])
    },
  )
})

test('List: built-in vertical roving + trailing row actions + no stopPropagation on actions', async () => {
  const observedAtParent: string[] = []
  await withMountedRoot(
    e(
      'div',
      { onKeyDown: (ev: React.KeyboardEvent) => observedAtParent.push(ev.key) },
      e(
        List,
        { label: 'Rules' },
        e(ListRow, {
          title: 'Rule 1',
          onSelect: () => undefined,
          trailing: e(Switch, { checked: true, onChange: () => undefined, 'aria-label': 'Enable Rule 1' }),
          actions: e('button', { type: 'button', className: 'row-del' }, 'Delete 1'),
        }),
        e(ListRow, {
          title: 'Rule 2',
          selected: true,
          onSelect: () => undefined,
          actions: e('button', { type: 'button', className: 'row-del' }, 'Delete 2'),
        }),
      ),
    ),
    async ({ host }) => {
      const triggers = Array.from(host.querySelectorAll<HTMLButtonElement>('.helmx-list-row-trigger'))
      const switchBtn = host.querySelector<HTMLButtonElement>('[role="switch"]')!
      const delButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('.row-del'))

      assert.ok(tabIndexOf(triggers[1]!) === 0 && tabIndexOf(triggers[0]!) === -1)
      assert.ok(tabIndexOf(switchBtn) === -1 && delButtons.every((b) => tabIndexOf(b) === -1))

      await actRender(() => triggers[0]!.focus())
      await key(triggers[0]!, { key: 'ArrowRight' })
      assert.ok(document.activeElement === switchBtn)
      await key(switchBtn, { key: 'ArrowRight' })
      assert.ok(document.activeElement === delButtons[0])
      await key(delButtons[0]!, { key: 'ArrowDown' })
      assert.ok(document.activeElement === triggers[1])
      await key(triggers[1]!, { key: 'ArrowRight' })
      assert.ok(document.activeElement === delButtons[1])
      await key(delButtons[1]!, { key: 'ArrowLeft' })
      assert.ok(document.activeElement === triggers[1])

      observedAtParent.length = 0
      await key(delButtons[1]!, { key: 'k', metaKey: true })
      assert.deepEqual(observedAtParent, ['k'])
    },
  )
})

test('useArrowItemNavigation: horizontal mode, [hidden] skip, aria-selected stop, and useListKeyboardNav', async () => {
  function HorizontalBar() {
    const nav = useArrowItemNavigation<HTMLDivElement>({
      itemSelector: '.tool-btn',
      orientation: 'horizontal',
      roving: true,
    })
    return e(
      'div',
      { ref: nav.containerRef, role: 'toolbar', onKeyDown: nav.onKeyDown, onFocusCapture: nav.onFocusCapture },
      e('button', { type: 'button', className: 'tool-btn' }, 'One'),
      e('button', { type: 'button', className: 'tool-btn', hidden: true }, 'Hidden'),
      e('button', { type: 'button', className: 'tool-btn', 'aria-selected': 'true' }, 'Two'),
      e('button', { type: 'button', className: 'tool-btn' }, 'Three'),
    )
  }

  await withMountedRoot(e(HorizontalBar), async ({ host }) => {
    const btns = Array.from(host.querySelectorAll<HTMLButtonElement>('.tool-btn'))
    assert.ok(tabIndexOf(btns[2]!) === 0 && tabIndexOf(btns[0]!) === -1 && tabIndexOf(btns[3]!) === -1)
    await actRender(() => btns[0]!.focus())
    await key(btns[0]!, { key: 'ArrowRight' })
    assert.ok(document.activeElement === btns[2])
    await key(btns[2]!, { key: 'ArrowRight' })
    assert.ok(document.activeElement === btns[3])
    await key(btns[3]!, { key: 'ArrowLeft' })
    assert.ok(document.activeElement === btns[2])
  })

  const selected: number[] = []
  let latestNav: ReturnType<typeof useListKeyboardNav> | null = null
  function ListNavHarness() {
    latestNav = useListKeyboardNav({
      count: 4,
      initialIndex: 0,
      isDisabled: (i) => i === 1 || i === 3,
      onSelect: (i) => selected.push(i),
    })
    return e('div', { 'data-active': latestNav.activeIndex })
  }

  const makeEv = (init: Partial<Parameters<ReturnType<typeof useListKeyboardNav>['onKeyDown']>[0]>) => {
    let prevented = Boolean(init.defaultPrevented)
    return {
      key: 'ArrowDown',
      ...init,
      get defaultPrevented() {
        return prevented
      },
      preventDefault() {
        prevented = true
      },
    }
  }

  await withMountedRoot(e(ListNavHarness), async () => {
    await actRender(() => {
      latestNav!.onKeyDown(makeEv({ key: 'ArrowDown', shiftKey: true }))
      latestNav!.onKeyDown(makeEv({ key: 'ArrowDown', ctrlKey: true }))
      latestNav!.onKeyDown(makeEv({ key: 'ArrowDown', defaultPrevented: true }))
    })
    assert.equal(latestNav!.activeIndex, 0)
    await actRender(() => latestNav!.onKeyDown(makeEv({ key: 'ArrowDown' })))
    assert.equal(latestNav!.activeIndex, 2)
    await actRender(() => latestNav!.onKeyDown(makeEv({ key: 'End' })))
    assert.equal(latestNav!.activeIndex, 2)
    await actRender(() => latestNav!.onKeyDown(makeEv({ key: 'Enter' })))
    assert.deepEqual(selected, [2])
  })
})

test('DialogContent: unmounted trigger falls back to surviving sibling or main#helmx-main (never body)', async () => {
  const mk = (open: boolean, showFirst: boolean, showSecond: boolean) =>
    e(
      'main',
      { id: 'helmx-main', tabIndex: -1 },
      e(
        'div',
        { role: 'list' },
        showFirst ? e('button', { type: 'button', className: 'row-a' }, 'Row A') : null,
        showSecond ? e('button', { type: 'button', className: 'row-b' }, 'Row B') : null,
      ),
      e(
        Dialog,
        { open, onOpenChange: () => undefined },
        e(DialogPortal, null, e(DialogContent, { className: 'helmx-modal' }, e(DialogTitle, null, 'Delete item'))),
      ),
    )

  await withMountedRoot(mk(false, true, true), async ({ host, rerender }) => {
    const rowA = host.querySelector<HTMLButtonElement>('.row-a')!
    await actRender(() => rowA.focus())
    await rerender(mk(true, true, true))
    await rerender(mk(false, false, true))
    await flushMacrotask(20)
    const rowB = host.querySelector<HTMLButtonElement>('.row-b')!
    assert.ok(document.activeElement === rowB)

    await actRender(() => rowB.focus())
    await rerender(mk(true, false, true))
    await rerender(mk(false, false, false))
    await flushMacrotask(20)
    assert.ok(document.activeElement === host.querySelector('main#helmx-main'))
  })
})

test('DialogContent: trigger-less dialog returns focus to opener unless prevented', async () => {
  const mk = (open: boolean, onCloseAutoFocus?: (event: Event) => void) =>
    e(
      'div',
      null,
      e('button', { type: 'button', className: 'opener' }, 'Open'),
      e('button', { type: 'button', className: 'other' }, 'Other'),
      e(
        Dialog,
        { open, onOpenChange: () => undefined },
        e(
          DialogPortal,
          null,
          e(
            DialogContent,
            { className: 'helmx-modal', onCloseAutoFocus },
            e(DialogTitle, null, 'Details'),
            e('button', { type: 'button', className: 'inside' }, 'Inside'),
          ),
        ),
      ),
    )

  await withMountedRoot(mk(false), async ({ host, rerender }) => {
    const opener = host.querySelector<HTMLButtonElement>('.opener')!
    const other = host.querySelector<HTMLButtonElement>('.other')!

    await actRender(() => opener.focus())
    assert.ok(document.activeElement === opener)
    await rerender(mk(true))
    const content = host.ownerDocument.querySelector<HTMLElement>('[role="dialog"]')!
    assert.ok(content !== null && document.activeElement === content)

    await rerender(mk(false))
    await flushMacrotask(20)
    assert.ok(document.activeElement === opener)

    const preventToOther = (event: Event) => {
      event.preventDefault()
      other.focus()
    }
    await actRender(() => other.focus())
    await rerender(mk(true, preventToOther))
    await rerender(mk(false, preventToOther))
    await flushMacrotask(20)
    assert.ok(document.activeElement === other)
  })
})

test('DialogContent: passive scroll region returns to pane on pointer focus, directly on focus-visible', async () => {
  const mk = (open: boolean) =>
    e(
      'main',
      { id: 'helmx-main', tabIndex: -1 },
      e(
        'div',
        { className: 'helmx-primary-pane', 'data-helmx-panel': 'primary', tabIndex: -1 },
        e('div', { className: 'timeline-scroll', role: 'region', tabIndex: 0, 'aria-label': 'Conversation' }, 'Hello'),
      ),
      e(
        Dialog,
        { open, onOpenChange: () => undefined },
        e(
          DialogPortal,
          null,
          e(
            DialogContent,
            { className: 'helmx-modal' },
            e(DialogTitle, null, 'Omnibox'),
            e('input', { type: 'text', className: 'search-input' }),
          ),
        ),
      ),
    )

  await withMountedRoot(mk(false), async ({ host, rerender }) => {
    const pane = host.querySelector<HTMLElement>('.helmx-primary-pane')!
    const scrollRegion = host.querySelector<HTMLElement>('.timeline-scroll')!
    let focusVisible = false
    const originalMatches = scrollRegion.matches.bind(scrollRegion)
    scrollRegion.matches = (selector: string) =>
      selector === ':focus-visible' ? focusVisible : originalMatches(selector)

    await actRender(() => scrollRegion.focus())
    assert.ok(document.activeElement === scrollRegion)
    await rerender(mk(true))
    await rerender(mk(false))
    await flushMacrotask(20)
    assert.ok(document.activeElement === pane)

    focusVisible = true
    await actRender(() => scrollRegion.focus())
    assert.ok(document.activeElement === scrollRegion)
    await rerender(mk(true))
    await rerender(mk(false))
    await flushMacrotask(20)
    assert.ok(document.activeElement === scrollRegion)
  })
})
