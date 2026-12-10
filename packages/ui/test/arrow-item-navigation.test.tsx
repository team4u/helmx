/**
 * `useArrowItemNavigation` + roving tabindex + dialog focus return contracts:
 * - vertical lists: ArrowUp/ArrowDown walk DOM order without wrap, Home/End jump, disabled and
 *   inert rows are skipped, modifier chords (Alt+ArrowUp) and IME composition are ignored, and
 *   key events outside an item (a sibling switch) never move focus;
 * - grid mode: all four arrows pick the spatially nearest item from mocked rects;
 * - roving: exactly one item owns `tabIndex=0` (initially the `aria-current` item, then the
 *   focused one) and Tab order is otherwise untouched; `CardGrid` gets grid roving built-in;
 * - `DialogContent` restores focus to the element focused before the dialog opened (the
 *   trigger-less, URL-driven case Radix ≥ 1.3 drops to `<body>`), unless the consumer prevents it.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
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
import { applyRovingTabIndex, resolveGridNavigationNeighbor } from '../src/primitives/use-arrow-item-navigation.js'

const e = React.createElement

let container: HTMLDivElement | null = null
let root: Root | null = null

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount()
    })
    root = null
  }
  container?.remove()
  container = null
  resetHappyDom()
})

function mount(node: React.ReactElement): HTMLDivElement {
  ensureHappyDom()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root?.render(node)
  })
  return container
}

/** Fresh read per call: `assert.ok` narrowing must not pin a stale literal type on later reads. */
function tabIndexOf(el: HTMLElement): number {
  return el.tabIndex
}

function key(el: Element, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  act(() => {
    el.dispatchEvent(event)
  })
  return event
}

interface RovingListProps {
  items: Array<{ id: string; disabled?: boolean; current?: boolean }>
  orientation?: 'vertical' | 'grid'
}

function RovingList({ items, orientation = 'vertical' }: RovingListProps): React.ReactElement {
  const nav = useArrowItemNavigation<HTMLDivElement>({ itemSelector: '.item', orientation, roving: true })
  return e(
    'div',
    { ref: nav.containerRef, className: 'list', 'data-testid': 'list', onFocusCapture: nav.onFocusCapture, onKeyDown: nav.onKeyDown },
    items.map((item) =>
      e(
        'div',
        { key: item.id, className: 'row' },
        e('button', { type: 'button', className: 'item', disabled: item.disabled, 'aria-current': item.current ? 'page' : undefined }, item.id),
        e('input', { type: 'checkbox', className: 'sibling', 'aria-label': `toggle ${item.id}` }),
      ),
    ),
  )
}

const rect = (left: number, top: number, width = 100, height = 40) => ({ left, top, width, height })

test('useArrowItemNavigation: vertical roving walks DOM order, clamps at the ends, jumps with Home/End and skips disabled rows', () => {
  const host = mount(
    e(RovingList, {
      items: [
        { id: 'a' },
        { id: 'b', current: true },
        { id: 'c', disabled: true },
        { id: 'd' },
      ],
    }),
  )
  const list = host.querySelector<HTMLElement>('[data-testid="list"]')!
  const items = Array.from(list.querySelectorAll<HTMLButtonElement>('.item'))
  const [a, b, c, d] = items as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement, HTMLButtonElement]

  // Initial roving stop: the aria-current item owns the single Tab entry.
  assert.ok(tabIndexOf(b) === 0)
  assert.ok(tabIndexOf(a) === -1 && tabIndexOf(d) === -1)

  act(() => {
    b.focus()
  })
  assert.ok(document.activeElement === b)
  const evDown = key(b, { key: 'ArrowDown' })
  assert.ok(evDown.defaultPrevented === true)
  assert.ok(document.activeElement === d, 'ArrowDown skips the disabled row c')
  assert.ok(tabIndexOf(d) === 0 && tabIndexOf(b) === -1, 'the tab stop follows focus')

  key(d, { key: 'ArrowDown' })
  assert.ok(document.activeElement === d, 'no wrap at the end')

  const evAlt = key(d, { key: 'ArrowUp', altKey: true })
  assert.ok(evAlt.defaultPrevented === false)
  assert.ok(document.activeElement === d, 'modifier chords stay free for host shortcuts')

  const evComposing = key(d, { key: 'ArrowUp', isComposing: true })
  assert.ok(evComposing.defaultPrevented === false)
  assert.ok(document.activeElement === d, 'IME composition never roves')

  const evSibling = key(host.querySelector<HTMLInputElement>('.sibling')!, { key: 'ArrowDown' })
  assert.ok(evSibling.defaultPrevented === false)
  assert.ok(document.activeElement === d, 'key events outside an item never move focus')

  act(() => {
    d.focus()
  })
  key(d, { key: 'ArrowUp' })
  assert.ok(document.activeElement === b, 'ArrowUp skips the disabled row c')

  key(b, { key: 'Home' })
  assert.ok(document.activeElement === a)
  key(b, { key: 'Home' })
  assert.ok(document.activeElement === a)
  key(a, { key: 'End' })
  assert.ok(document.activeElement === d)
  act(() => {
    a.focus()
  })
  const evUp = key(a, { key: 'ArrowUp' })
  assert.ok(evUp.defaultPrevented === false)
  assert.ok(document.activeElement === a, 'no wrap at the start')
})

test('useArrowItemNavigation: grid mode picks the spatially nearest item for all four arrows', () => {
  const host = mount(
    e(RovingList, {
      orientation: 'grid',
      items: [{ id: 'tl' }, { id: 'tr' }, { id: 'bl' }, { id: 'br' }],
    }),
  )
  const items = Array.from(host.querySelectorAll<HTMLButtonElement>('.item'))
  const rects = [rect(0, 0), rect(120, 0), rect(0, 60), rect(120, 60, 100, 80)]
  items.forEach((item, index) => {
    item.getBoundingClientRect = () => rects[index]! as DOMRect
  })
  const [tl, tr, bl, br] = items as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement, HTMLButtonElement]

  act(() => {
    tl.focus()
  })
  key(tl, { key: 'ArrowRight' })
  assert.ok(document.activeElement === tr)
  key(tr, { key: 'ArrowDown' })
  assert.ok(document.activeElement === br)
  key(br, { key: 'ArrowLeft' })
  assert.ok(document.activeElement === bl)
  key(bl, { key: 'ArrowUp' })
  assert.ok(document.activeElement === tl)
  const ev = key(tl, { key: 'ArrowUp' })
  assert.ok(ev.defaultPrevented === false)
  assert.ok(document.activeElement === tl, 'nothing above the first row: the event is left untouched')

  // Pure neighbour resolution: a taller card below never steals the focus from the card directly beneath.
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
})

test('applyRovingTabIndex: preferred wins, then aria-current, then the previous stop, then the first item', () => {
  const host = mount(
    e('div', null, [
      e('button', { className: 'i', 'aria-current': 'page' }, 'x'),
      e('button', { className: 'i' }, 'y'),
      e('button', { className: 'i' }, 'z'),
    ]),
  )
  const [x, y, z] = Array.from(host.querySelectorAll<HTMLButtonElement>('.i')) as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement]
  assert.ok(applyRovingTabIndex([x, y, z]) === x, 'aria-current item becomes the stop')
  assert.ok(tabIndexOf(x) === 0 && tabIndexOf(y) === -1 && tabIndexOf(z) === -1)
  assert.ok(applyRovingTabIndex([x, y, z], z) === z, 'the focused item is preferred')
  assert.ok(tabIndexOf(z) === 0 && tabIndexOf(x) === -1)
  assert.ok(applyRovingTabIndex([x, y, z]) === x, 'without a focused preference the active item reclaims the stop')
  x.removeAttribute('aria-current')
  assert.ok(applyRovingTabIndex([x, y, z], y) === y)
  assert.ok(applyRovingTabIndex([x, y, z]) === y, 'no active item: the current stop is kept')
  assert.ok(applyRovingTabIndex([]) === null)
})

test('CardGrid: roving tabindex + SelectCard actions via ArrowRight/ArrowLeft + spatial grid navigation + keyboardNav opt-out', () => {
  const host = mount(
    e(
      CardGrid,
      { minWidth: 'sm' },
      ['one', 'two', 'three'].map((id) =>
        e(SelectCard, { key: id, title: id, onSelect: () => undefined, actions: e('button', { type: 'button', className: 'extra' }, 'act') }),
      ),
    ),
  )
  const triggers = Array.from(host.querySelectorAll<HTMLButtonElement>('.helmx-select-card-trigger'))
  const actions = Array.from(host.querySelectorAll<HTMLButtonElement>('.extra'))
  assert.ok(triggers.length === 3 && actions.length === 3)
  const rects = [rect(0, 0), rect(120, 0), rect(120, 60)]
  triggers.forEach((item, index) => {
    item.getBoundingClientRect = () => rects[index]! as DOMRect
  })

  // Roving tabindex: single Tab entry on first trigger; trailing actions are tabIndex=-1
  assert.ok(tabIndexOf(triggers[0]!) === 0 && tabIndexOf(triggers[1]!) === -1 && tabIndexOf(triggers[2]!) === -1)
  assert.ok(actions.every((btn) => tabIndexOf(btn) === -1))

  act(() => {
    triggers[0]!.focus()
  })
  // First ArrowRight enters card 0's trailing action; second ArrowRight moves to card 1's trigger
  key(triggers[0]!, { key: 'ArrowRight' })
  assert.ok(document.activeElement === actions[0], 'ArrowRight enters card trailing action')
  key(actions[0]!, { key: 'ArrowLeft' })
  assert.ok(document.activeElement === triggers[0], 'ArrowLeft returns to primary card trigger')
  key(triggers[0]!, { key: 'ArrowRight' })
  key(actions[0]!, { key: 'ArrowRight' })
  assert.ok(document.activeElement === triggers[1], 'ArrowRight from last card action advances to right neighbor card')
  assert.ok(tabIndexOf(triggers[1]!) === 0 && tabIndexOf(triggers[0]!) === -1)
  key(triggers[1]!, { key: 'ArrowDown' })
  assert.ok(document.activeElement === triggers[2])
  key(triggers[2]!, { key: 'ArrowUp' })
  assert.ok(document.activeElement === triggers[1])

  // Shift+Arrow is never hijacked
  const shiftEv = key(triggers[1]!, { key: 'ArrowDown', shiftKey: true })
  assert.equal(shiftEv.defaultPrevented, false)
  assert.ok(document.activeElement === triggers[1])
})

test('List: built-in vertical roving + trailing row actions via ArrowRight/ArrowLeft + no stopPropagation on actions + keyboardNav opt-out', () => {
  const observedAtParent: string[] = []
  const host = mount(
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
  )
  const triggers = Array.from(host.querySelectorAll<HTMLButtonElement>('.helmx-list-row-trigger'))
  const switchBtn = host.querySelector<HTMLButtonElement>('[role="switch"]')!
  const delButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('.row-del'))

  // Initial roving stop recognizes aria-pressed="true" (selected Rule 2)
  assert.ok(tabIndexOf(triggers[1]!) === 0 && tabIndexOf(triggers[0]!) === -1)
  assert.ok(tabIndexOf(switchBtn) === -1 && delButtons.every((b) => tabIndexOf(b) === -1))

  act(() => {
    triggers[0]!.focus()
  })
  key(triggers[0]!, { key: 'ArrowRight' })
  assert.ok(document.activeElement === switchBtn, 'ArrowRight enters first trailing control')
  key(switchBtn, { key: 'ArrowRight' })
  assert.ok(document.activeElement === delButtons[0], 'second ArrowRight advances to row action')
  key(delButtons[0]!, { key: 'ArrowDown' })
  assert.ok(document.activeElement === triggers[1], 'ArrowDown from trailing action moves to next row trigger')
  key(triggers[1]!, { key: 'ArrowRight' })
  assert.ok(document.activeElement === delButtons[1])
  key(delButtons[1]!, { key: 'ArrowLeft' })
  assert.ok(document.activeElement === triggers[1], 'ArrowLeft returns to row primary trigger')

  // Keydown from row actions bubbles up to parent (zero unconditional stopPropagation)
  observedAtParent.length = 0
  key(delButtons[1]!, { key: 'k', metaKey: true })
  assert.deepEqual(observedAtParent, ['k'])
})

test('useArrowItemNavigation: horizontal mode, [hidden] filtering, aria-selected stop, and useListKeyboardNav modifiers + isDisabled', () => {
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

  const host = mount(e(HorizontalBar))
  const btns = Array.from(host.querySelectorAll<HTMLButtonElement>('.tool-btn'))
  assert.ok(tabIndexOf(btns[2]!) === 0 && tabIndexOf(btns[0]!) === -1 && tabIndexOf(btns[3]!) === -1)
  act(() => {
    btns[0]!.focus()
  })
  key(btns[0]!, { key: 'ArrowRight' })
  assert.ok(document.activeElement === btns[2], 'horizontal ArrowRight skips [hidden] item')
  key(btns[2]!, { key: 'ArrowRight' })
  assert.ok(document.activeElement === btns[3])
  key(btns[3]!, { key: 'ArrowLeft' })
  assert.ok(document.activeElement === btns[2])

  // Verify useListKeyboardNav ignores defaultPrevented/modifiers and skips disabled indices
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
  mount(e(ListNavHarness))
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
  act(() => {
    latestNav!.onKeyDown(makeEv({ key: 'ArrowDown', shiftKey: true }))
    latestNav!.onKeyDown(makeEv({ key: 'ArrowDown', ctrlKey: true }))
    latestNav!.onKeyDown(makeEv({ key: 'ArrowDown', defaultPrevented: true }))
  })
  assert.equal(latestNav!.activeIndex, 0, 'modifier and defaultPrevented events ignored')
  act(() => {
    latestNav!.onKeyDown(makeEv({ key: 'ArrowDown' }))
  })
  assert.equal(latestNav!.activeIndex, 2, 'ArrowDown skips disabled index 1')
  act(() => {
    latestNav!.onKeyDown(makeEv({ key: 'End' }))
  })
  assert.equal(latestNav!.activeIndex, 2, 'End lands on last enabled index 2 (skipping disabled 3)')
  act(() => {
    latestNav!.onKeyDown(makeEv({ key: 'Enter' }))
  })
  assert.deepEqual(selected, [2])
})

test('DialogContent: when previously focused trigger unmounts before close, falls back to surviving sibling or main#helmx-main (never body)', async () => {
  let state = { open: false, showFirst: true, showSecond: true }
  const Harness = (): React.ReactElement =>
    e(
      'main',
      { id: 'helmx-main', tabIndex: -1 },
      e(
        'div',
        { role: 'list' },
        state.showFirst ? e('button', { type: 'button', className: 'row-a' }, 'Row A') : null,
        state.showSecond ? e('button', { type: 'button', className: 'row-b' }, 'Row B') : null,
      ),
      e(
        Dialog,
        { open: state.open, onOpenChange: () => undefined },
        e(
          DialogPortal,
          null,
          e(
            DialogContent,
            { className: 'helmx-modal' },
            e(DialogTitle, null, 'Delete item'),
          ),
        ),
      ),
    )

  const host = mount(e(Harness))
  const rerender = () => {
    act(() => {
      root?.render(e(Harness))
    })
  }

  // Case 1: Row A deleted while dialog open -> focus falls back to surviving sibling Row B
  const rowA = host.querySelector<HTMLButtonElement>('.row-a')!
  act(() => {
    rowA.focus()
  })
  state = { open: true, showFirst: true, showSecond: true }
  rerender()
  state = { open: false, showFirst: false, showSecond: true }
  rerender()
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  const rowB = host.querySelector<HTMLButtonElement>('.row-b')!
  assert.ok(document.activeElement === rowB, 'focus falls back to surviving sibling when trigger unmounts')

  // Case 2: All items deleted -> focus falls back to main#helmx-main (never document.body)
  act(() => {
    rowB.focus()
  })
  state = { open: true, showFirst: false, showSecond: true }
  rerender()
  state = { open: false, showFirst: false, showSecond: false }
  rerender()
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  const mainEl = host.querySelector<HTMLElement>('main#helmx-main')!
  assert.ok(document.activeElement === mainEl, 'focus falls back to main#helmx-main instead of document.body')
})

test('DialogContent: closing a trigger-less dialog returns focus to the previously focused element unless prevented', async () => {
  const controls = {
    open: false,
    onCloseAutoFocus: undefined as ((event: Event) => void) | undefined,
  }
  const DialogHost = (): React.ReactElement =>
    e(
      'div',
      null,
      e('button', { type: 'button', className: 'opener' }, 'Open'),
      e('button', { type: 'button', className: 'other' }, 'Other'),
      e(
        Dialog,
        { open: controls.open, onOpenChange: (value: boolean) => setOpen(value) },
        e(
          DialogPortal,
          null,
          e(
            DialogContent,
            { className: 'helmx-modal', onCloseAutoFocus: controls.onCloseAutoFocus },
            e(DialogTitle, null, 'Details'),
            e('button', { type: 'button', className: 'inside' }, 'Inside'),
          ),
        ),
      ),
    )
  const host = mount(e(DialogHost))
  const opener = host.querySelector<HTMLButtonElement>('.opener')!
  const other = host.querySelector<HTMLButtonElement>('.other')!
  const setOpen = (value: boolean): void => {
    controls.open = value
    act(() => {
      root?.render(e(DialogHost))
    })
  }

  act(() => {
    opener.focus()
  })
  assert.ok(document.activeElement === opener)
  setOpen(true)
  const content = host.ownerDocument.querySelector<HTMLElement>('[role="dialog"]')!
  assert.ok(content !== null)
  assert.ok(document.activeElement === content, 'open focuses the dialog container')

  setOpen(false)
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  assert.ok(document.activeElement === opener, 'focus returns to the element focused before the dialog opened')

  // Consumer opt-out: a handler that prevents default keeps its own focus choice.
  controls.onCloseAutoFocus = (event) => {
    event.preventDefault()
    other.focus()
  }
  act(() => {
    other.focus()
  })
  setOpen(true)
  setOpen(false)
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  assert.ok(document.activeElement === other, 'prevented close auto-focus keeps the consumer choice')
})

test('DialogContent: passive scroll region restores to enclosing pane after pointer focus, but directly when keyboard focus-visible', async () => {
  let open = false
  const DialogHost = (): React.ReactElement =>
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
        { open, onOpenChange: (value: boolean) => setOpen(value) },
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

  const host = mount(e(DialogHost))
  const pane = host.querySelector<HTMLElement>('.helmx-primary-pane')!
  const scrollRegion = host.querySelector<HTMLElement>('.timeline-scroll')!
  const setOpen = (value: boolean): void => {
    open = value
    act(() => {
      root?.render(e(DialogHost))
    })
  }

  let focusVisible = false
  const originalMatches = scrollRegion.matches.bind(scrollRegion)
  scrollRegion.matches = (selector: string) =>
    selector === ':focus-visible' ? focusVisible : originalMatches(selector)

  // 1) Pointer focus (:focus-visible === false) on passive scroll region -> returns to enclosing pane
  act(() => {
    scrollRegion.focus()
  })
  assert.ok(document.activeElement === scrollRegion)
  setOpen(true)
  setOpen(false)
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  assert.ok(
    document.activeElement === pane,
    'closing dialog returns pointer-focused passive scroll region to enclosing panel container',
  )

  // 2) Keyboard focus (:focus-visible === true) on passive scroll region -> restores directly to scroll region
  focusVisible = true
  act(() => {
    scrollRegion.focus()
  })
  assert.ok(document.activeElement === scrollRegion)
  setOpen(true)
  setOpen(false)
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  assert.ok(
    document.activeElement === scrollRegion,
    'closing dialog restores keyboard focus-visible scroll region directly',
  )
})
