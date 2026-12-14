/**
 * `<TabCountButton>` & `<TabSwitcherDialog>` tests:
 * count formatting, corner StatusLight, inline SSR, stable order, active center scroll,
 * search threshold, mobile vs desktop focus, focus return, no nested buttons,
 * popstate/hashchange auto-close, Screen tab bridge, semantic groups, portal/keyboard contract.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React, { Activity } from 'react'
import { renderToString } from 'react-dom/server'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import {
  actClick,
  actEvent,
  actKey,
  actRender,
  actType,
  flushMacrotask,
  withMountedRoot,
} from './helpers/dom-harness.js'

const {
  TabCountButton,
  TabSwitcherDialog,
  Button,
  DropdownMenuItem,
  Screen,
  ScreenFrame,
  ScreenHostContext,
  ScreenTopbarTrailingContext,
  useScreenTabHost,
  useScreenSidebarHosted,
} = await import('../src/index.js')
import type {
  TabStripItem,
  ScreenTabMetaUpdate,
  ScreenBeforeTabCloseHandler,
  StatusLightTone,
} from '../src/index.js'

const e = React.createElement

function mockViewport(options: { coarse: boolean; width: number }): () => void {
  const origMatchMedia = window.matchMedia
  const origInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: options.width })
  window.matchMedia = ((query: string) => ({
    matches: query.includes('pointer: coarse')
      ? options.coarse
      : query.includes('max-width: 680px')
        ? options.width <= 680
        : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia

  return () => {
    window.matchMedia = origMatchMedia
    if (origInnerWidth) Object.defineProperty(window, 'innerWidth', origInnerWidth)
  }
}

const highlightedKey = (root: ParentNode) =>
  root.querySelector('.helmx-tab-switcher-row[data-highlighted="true"]')?.getAttribute('data-tab-key')

const rowKeys = (root: ParentNode) =>
  Array.from(root.querySelectorAll<HTMLElement>('.helmx-tab-switcher-row')).map((el) =>
    el.getAttribute('data-tab-key'),
  )

test('TabCountButton SSR and DOM: formatting (0, 1..99, 99+), StatusLight, active state, click', async () => {
  const ssrHtml = renderToString(
    e(TabCountButton, {
      count: 142,
      statusTone: 'working',
      statusLabel: 'Background running',
      active: true,
      label: 'Open tabs (142)',
    }),
  )
  for (const re of [
    /helmx-tab-count-btn/,
    /is-active/,
    /aria-pressed="true"/,
    /aria-label="Open tabs \(142\)"/,
    /data-count="99\+"/,
    /data-overflow="true"/,
    /helmx-tab-count-frame is-overflow/,
    />99\+</,
    /helmx-tab-count-status/,
    /helmx-status-light-working/,
  ]) {
    assert.match(ssrHtml, re)
  }
  assert.doesNotMatch(ssrHtml, /helmx-sr-only/, 'decorative corner StatusLight must not inject sr-only text')

  const buttonRef = React.createRef<HTMLButtonElement>()
  let clicks = 0
  await withMountedRoot(
    e(TabCountButton, {
      ref: buttonRef,
      count: 4,
      label: 'Switch tabs',
      title: '4 open tabs',
      onClick: () => {
        clicks += 1
      },
    }),
    async ({ host, rerender }) => {
      const btn = host.querySelector<HTMLButtonElement>('.helmx-tab-count-btn')!
      assert.ok(btn !== null)
      assert.ok(buttonRef.current === btn, 'TabCountButton forwards DOM ref')
      assert.equal(btn.getAttribute('aria-label'), 'Switch tabs')
      assert.equal(btn.getAttribute('title'), '4 open tabs')
      assert.equal(btn.querySelector('.helmx-tab-count-frame')?.textContent, '4')
      assert.equal(btn.getAttribute('data-overflow'), null)
      assert.ok(btn.querySelector('.helmx-tab-count-status') === null)

      await actClick(btn)
      assert.equal(clicks, 1)

      for (const [count, expectedText, expectedOverflow] of [
        [-3, '0', null],
        [99, '99', null],
        [100, '99+', 'true'],
      ] as const) {
        await rerender(e(TabCountButton, { count, label: 'Tabs' }))
        assert.equal(host.querySelector('.helmx-tab-count-frame')?.textContent, expectedText)
        assert.equal(host.querySelector('.helmx-tab-count-btn')?.getAttribute('data-overflow'), expectedOverflow)
      }
    },
  )
})

test('TabSwitcherDialog SSR inline renders rows, metadata, headerActions, and header actions menu cleanly', () => {
  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', icon: 'clock', fixed: true },
    { key: 't1', label: 'Draft Spec', icon: 'file-text', preview: true, subtitle: 'docs/spec.md' },
    {
      key: 't2',
      label: 'Build Fix',
      icon: 'message-square',
      dirty: true,
      statusTone: 'blocked',
      statusLabel: 'Needs approval',
    },
    { key: 't3', label: 'Scratchpad', icon: 'file-text', dirty: true },
  ]

  const html = renderToString(
    e(TabSwitcherDialog, {
      open: true,
      inline: true,
      onOpenChange: () => {},
      title: 'Workspace Tabs',
      items,
      activeKey: 't2',
      onActivate: () => {},
      onClose: () => {},
      onPin: () => {},
      headerActions: e(Button, { size: 'sm', variant: 'primary' }, 'New Topic'),
      menuItems: e(DropdownMenuItem, { onSelect: () => {} }, 'Close All'),
    }),
  )

  for (const re of [
    /helmx-tab-switcher/,
    /Workspace Tabs/,
    /Draft Spec/,
    /docs\/spec\.md/,
    /is-preview/,
    /helmx-tab-switcher-dirty/,
    /helmx-status-light-blocked/,
    /New Topic/,
    /helmx-tab-switcher-more-btn/,
    /aria-label="Tab actions"/,
  ]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, /helmx-tab-switcher-footer/, 'no bottom footer bar is rendered')
  assert.doesNotMatch(html, /helmx-tab-switcher-search/, 'search is hidden when items.length < 6')
  assert.doesNotMatch(html, /Close Recent/, 'fixed tab must not render a close button')

  const emptyMenuHtml = renderToString(
    e(TabSwitcherDialog, {
      open: true,
      inline: true,
      onOpenChange: () => {},
      items,
      activeKey: 't2',
      onActivate: () => {},
      menuItems: e(React.Fragment, null, false, null),
    }),
  )
  assert.doesNotMatch(emptyMenuHtml, /helmx-tab-switcher-more-btn/, 'empty menuItems fragment omits `...` trigger')

  const host = document.createElement('div')
  host.innerHTML = html
  const row = (key: string) => host.querySelector<HTMLElement>(`.helmx-tab-switcher-row[data-tab-key="${key}"]`)!
  const t2Row = row('t2')
  assert.ok(t2Row.querySelector('.helmx-tab-switcher-leading .helmx-status-light') === null)
  assert.ok(t2Row.querySelector('.helmx-tab-switcher-dirty') === null, 'statusTone takes priority over dirty')
  const t2Trailing = t2Row.querySelector<HTMLElement>('.helmx-tab-switcher-trailing')!
  assert.deepEqual([...t2Trailing.children].map((el) => el.classList[0]), ['helmx-status-light'])
  assert.ok(t2Row.classList.contains('is-active'))
  assert.equal(t2Row.querySelector('.helmx-tab-switcher-item')?.getAttribute('aria-current'), 'true')
  assert.ok(t2Row.querySelector('.helmx-tab-switcher-item .lucide-check') === null)
  assert.ok(host.querySelector('.helmx-tab-switcher-active-mark') === null)

  const t3Row = row('t3')
  assert.ok(t3Row.querySelector('.helmx-tab-switcher-title-line .helmx-tab-switcher-dirty') === null)
  assert.ok(t3Row.querySelector('.helmx-tab-switcher-trailing .helmx-tab-switcher-dirty') !== null)
  assert.ok(
    row('recent').querySelector('.helmx-tab-switcher-row-actions .helmx-tab-switcher-close-placeholder') !== null,
  )
  assert.deepEqual(
    [...row('t1').children].map((el) => el.classList[0]),
    ['helmx-tab-switcher-item', 'btn', 'helmx-tab-switcher-row-actions'],
  )
  assert.deepEqual(
    [...t2Row.children].map((el) => el.classList[0]),
    ['helmx-tab-switcher-item', 'helmx-tab-switcher-trailing', 'helmx-tab-switcher-row-actions'],
  )
})

test('TabSwitcherDialog DOM: order, scroll, search >= 6, focus, nav, actions, focus return', async () => {
  const items: TabStripItem[] = [
    { key: 'recent', label: 'Recent', icon: 'clock', fixed: true },
    { key: 'a', label: 'Alpha', subtitle: 'notes/alpha.md', preview: true },
    { key: 'b', label: 'Beta', subtitle: 'chat/beta', statusTone: 'working' },
    { key: 'c', label: 'Gamma', dirty: true },
    { key: 'd', label: 'Delta' },
    { key: 'e', label: 'Epsilon' },
  ]
  const events: string[] = []
  let restoreViewport = mockViewport({ coarse: true, width: 390 })

  const renderTree = (open: boolean) =>
    e(
      React.Fragment,
      null,
      e('button', { type: 'button', className: 'test-opener-btn' }, 'Open Switcher'),
      e(TabSwitcherDialog, {
        open,
        onOpenChange: (next) => events.push(`openChange:${String(next)}`),
        title: 'Open Tabs',
        items,
        activeKey: 'b',
        onActivate: (key) => events.push(`activate:${key}`),
        onClose: (key) => events.push(`close:${key}`),
        onPin: (key) => events.push(`pin:${key}`),
        headerActions: e(
          Button,
          { size: 'sm', variant: 'secondary', onClick: () => events.push('newTopic') },
          'New Topic',
        ),
        menuItems: e(DropdownMenuItem, { onSelect: () => events.push('reopen') }, 'Reopen last closed'),
      }),
    )

  const scrollCalls: Array<{ key: string | null; block: unknown }> = []
  const origScrollIntoView = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = function (this: HTMLElement, arg?: boolean | ScrollIntoViewOptions) {
    scrollCalls.push({
      key: this.getAttribute('data-tab-key'),
      block: typeof arg === 'object' && arg !== null ? arg.block : arg,
    })
  }

  try {
    await withMountedRoot(renderTree(false), async ({ host, rerender }) => {
      // 1. Mobile coarse viewport (390px): opener focus -> search MUST NOT auto-focus.
      const openerBtn = host.querySelector<HTMLButtonElement>('.test-opener-btn')!
      await actRender(() => openerBtn.focus())
      assert.ok(document.activeElement === openerBtn)

      await rerender(renderTree(true))
      await flushMacrotask(30)

      const dialog = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
      assert.ok(dialog !== null, 'dialog renders when open')
      assert.ok(scrollCalls.some((c) => c.key === 'b' && c.block === 'center'))

      const searchInput = dialog.querySelector<HTMLInputElement>('.helmx-tab-switcher-search input')!
      assert.ok(searchInput !== null)
      assert.equal(searchInput.type, 'text')
      assert.ok(document.activeElement !== searchInput, 'search input MUST NOT auto-focus on mobile')
      assert.ok(document.activeElement === dialog, 'dialog container receives focus on mobile open')

      for (const btn of Array.from(dialog.querySelectorAll('button'))) {
        assert.ok(btn.querySelector('button') === null, 'TabSwitcherDialog must have zero nested <button>')
      }
      assert.deepEqual(rowKeys(dialog), ['recent', 'a', 'b', 'c', 'd', 'e'])
      assert.ok(dialog.querySelector('button[aria-label="Close Recent"]') === null)
      const closeAlpha = dialog.querySelector<HTMLButtonElement>('button[aria-label="Close Alpha"]')!
      const pinAlpha = dialog.querySelector<HTMLButtonElement>('button[aria-label="Keep Open Alpha"]')!
      assert.ok(closeAlpha !== null && pinAlpha !== null)

      await actClick(pinAlpha)
      await actClick(closeAlpha)
      assert.deepEqual(events, ['pin:a', 'close:a'])

      const moreBtn = dialog.querySelector<HTMLButtonElement>('.helmx-tab-switcher-more-btn')!
      assert.ok(moreBtn !== null)
      assert.ok(dialog.querySelector('.helmx-tab-switcher-footer') === null)
      await actEvent(moreBtn, new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
      const reopenMenuItem = document.body.querySelector<HTMLElement>('.helmx-tab-switcher-menu [role="menuitem"]')!
      assert.ok(reopenMenuItem !== null)
      assert.equal(reopenMenuItem.textContent, 'Reopen last closed')
      await actClick(reopenMenuItem)
      assert.deepEqual(events, ['pin:a', 'close:a', 'reopen'])

      // Keyboard nav: b -> ArrowDown c -> End e -> Home recent -> Enter activates recent and closes.
      assert.equal(highlightedKey(dialog), 'b')
      for (const [key, expected] of [
        ['ArrowDown', 'c'],
        ['End', 'e'],
        ['Home', 'recent'],
      ] as const) {
        await actKey(dialog, key)
        assert.equal(highlightedKey(dialog), expected)
      }
      await actKey(dialog, 'Enter')
      assert.deepEqual(events, ['pin:a', 'close:a', 'reopen', 'activate:recent', 'openChange:false'])

      await rerender(renderTree(false))
      await flushMacrotask(0)
      assert.ok(document.activeElement === openerBtn, 'closing dialog restores focus to opener')

      // 2. Desktop fine-pointer viewport (1280px): focuses search, filtering & layered Escape work.
      restoreViewport()
      restoreViewport = mockViewport({ coarse: false, width: 1280 })
      events.length = 0

      await rerender(renderTree(true))
      const desktopDialog = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
      const desktopSearch = desktopDialog.querySelector<HTMLInputElement>('.helmx-tab-switcher-search input')!
      assert.ok(document.activeElement === desktopSearch)

      await actType(desktopSearch, 'notes/alpha')
      assert.deepEqual(rowKeys(desktopDialog), ['a'])

      await actKey(desktopSearch, 'Escape')
      assert.equal(desktopSearch.value, '')
      assert.deepEqual(events, [], 'first Escape clears query without closing dialog')

      await actType(desktopSearch, 'zzzz-no-match')
      assert.equal(desktopDialog.querySelectorAll('.helmx-tab-switcher-row').length, 0)
      assert.ok(desktopDialog.querySelector('.empty-state-compact') !== null)
    })
  } finally {
    HTMLElement.prototype.scrollIntoView = origScrollIntoView
    restoreViewport()
  }
})

test('TabSwitcherDialog auto-closes on popstate/hashchange, tracks latest onOpenChange, unbinds', async () => {
  const items: TabStripItem[] = [
    { key: 'a', label: 'Alpha' },
    { key: 'b', label: 'Beta' },
  ]
  const calls: string[] = []
  const mk = (open: boolean, tag: string) =>
    e(TabSwitcherDialog, {
      open,
      onOpenChange: (next) => calls.push(`${tag}:${String(next)}`),
      title: 'Open Tabs',
      items,
      activeKey: 'a',
      onActivate: () => {},
    })

  await withMountedRoot(mk(false, 'closed'), async ({ rerender }) => {
    await actEvent(window, new Event('popstate'))
    await actEvent(window, new Event('hashchange'))
    assert.deepEqual(calls, [], 'closed dialog must not listen to popstate/hashchange')

    await rerender(mk(true, 'v1'))
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') !== null)
    await rerender(mk(true, 'v2'))
    await actEvent(window, new Event('popstate'))
    assert.deepEqual(calls, ['v2:false'])

    await rerender(mk(true, 'v3'))
    await actEvent(window, new Event('hashchange'))
    assert.deepEqual(calls, ['v2:false', 'v3:false'])

    await rerender(mk(false, 'afterClose'))
    assert.ok(document.body.querySelector('.helmx-tab-switcher[role="dialog"]') === null)
    await actEvent(window, new Event('popstate'))
    await actEvent(window, new Event('hashchange'))
    assert.deepEqual(calls, ['v2:false', 'v3:false'])
  })
})

test('ScreenFrame renders ScreenTopbarTrailingContext control in .pane-actions and allows explicit suppression', () => {
  const trailing = e(TabCountButton, { count: 3, ariaLabel: '3 open tabs' })
  const html = renderToString(
    e(
      ScreenTopbarTrailingContext.Provider,
      { value: trailing },
      e(ScreenFrame, { title: 'Empty Center' }, e('div', null, 'Body')),
    ),
  )
  assert.match(html, /pane-actions/)
  assert.match(html, /helmx-tab-count-btn/)
  assert.match(html, /aria-label="3 open tabs"/)

  const suppressedHtml = renderToString(
    e(
      ScreenTopbarTrailingContext.Provider,
      { value: trailing },
      e(ScreenFrame, { title: 'Split Pane', topbarTrailing: null }, e('div', null, 'Body')),
    ),
  )
  assert.doesNotMatch(suppressedHtml, /helmx-tab-count-btn/)
  assert.doesNotMatch(suppressedHtml, /pane-actions/)
})

test('Screen tab bridge: useScreenTabHost, tab meta & beforeClose survive <Activity hidden>', async () => {
  assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('useScreenTabHost'))

  const sidebarSlot = document.createElement('div')
  document.body.appendChild(sidebarSlot)
  const metaUpdates: ScreenTabMetaUpdate[] = []
  const guardEvents: Array<'registered' | 'cleared'> = []
  const state: {
    activeGuard: ScreenBeforeTabCloseHandler | null
    capturedTabHost: ReturnType<typeof useScreenTabHost> | null
    capturedSidebarHosted: boolean
  } = { activeGuard: null, capturedTabHost: null, capturedSidebarHosted: false }
  const sidebarClaims: Array<{ claimed: boolean; label?: string }> = []
  let pinCalls = 0
  const closeCalls: Array<{ force?: boolean } | undefined> = []

  function DemoDocScreen(props: { title: string; dirty: boolean; guardEnabled: boolean; guardResult: boolean }) {
    state.capturedTabHost = useScreenTabHost()
    state.capturedSidebarHosted = useScreenSidebarHosted().hosted
    return e(
      Screen,
      {
        title: 'Notes',
        tabTitle: props.title,
        tabIcon: 'file-text',
        tabTooltip: `docs/${props.title}.md`,
        tabDirty: props.dirty,
        onBeforeTabClose: props.guardEnabled ? () => props.guardResult : undefined,
        sidebar: e('div', { className: 'demo-sidebar-tree' }, 'Tree'),
      },
      e('div', null, props.title),
    )
  }

  const renderHost = (opts: {
    mode: 'visible' | 'hidden'
    active: boolean
    title: string
    dirty: boolean
    guardEnabled: boolean
    guardResult: boolean
  }) => (
    <ScreenHostContext.Provider
      value={{
        hosted: true,
        multiDocHosted: true,
        active: opts.active,
        sidebarSlot: opts.active ? sidebarSlot : null,
        onSidebarClaimChange: (claimed, label) => sidebarClaims.push({ claimed, label }),
        onTabMetaChange: (meta) => metaUpdates.push(meta),
        setBeforeTabClose: (handler) => {
          state.activeGuard = handler
          guardEvents.push(handler !== null ? 'registered' : 'cleared')
        },
        onPinTab: () => {
          pinCalls += 1
        },
        onCloseTab: (closeOpts) => {
          closeCalls.push(closeOpts)
        },
      }}
    >
      <Activity mode={opts.mode}>
        <DemoDocScreen
          title={opts.title}
          dirty={opts.dirty}
          guardEnabled={opts.guardEnabled}
          guardResult={opts.guardResult}
        />
      </Activity>
    </ScreenHostContext.Provider>
  )

  try {
    await withMountedRoot(
      renderHost({ mode: 'visible', active: true, title: 'Spec', dirty: true, guardEnabled: true, guardResult: false }),
      async ({ rerender }) => {
        assert.equal(state.capturedTabHost?.multiDocHosted, true)
        assert.equal(state.capturedTabHost?.active, true)
        assert.equal(state.capturedSidebarHosted, true)
        assert.deepEqual(metaUpdates, [{ title: 'Spec', icon: 'file-text', tooltip: 'docs/Spec.md', dirty: true }])
        assert.deepEqual(guardEvents, ['registered'])
        assert.equal(await state.activeGuard?.(), false)
        assert.deepEqual(sidebarClaims, [{ claimed: true, label: 'Notes' }])
        assert.ok(sidebarSlot.querySelector('.demo-sidebar-tree') !== null)

        state.capturedTabHost?.pinTab?.()
        state.capturedTabHost?.closeTab?.({ force: true })
        assert.equal(pinCalls, 1)
        assert.deepEqual(closeCalls, [{ force: true }])

        await rerender(
          renderHost({
            mode: 'hidden',
            active: false,
            title: 'Spec',
            dirty: true,
            guardEnabled: true,
            guardResult: false,
          }),
        )
        assert.equal(sidebarClaims.at(-1)?.claimed, false)
        assert.equal(metaUpdates.length, 1, 'hiding Activity must NOT clear tabMeta in cleanup')
        assert.deepEqual(guardEvents, ['registered'], 'hiding Activity must NOT unregister beforeClose guard')
        assert.equal(await state.activeGuard?.(), false)

        await rerender(
          renderHost({
            mode: 'visible',
            active: true,
            title: 'Spec v2',
            dirty: false,
            guardEnabled: false,
            guardResult: true,
          }),
        )
        assert.equal(metaUpdates.at(-1)?.title, 'Spec v2')
        assert.equal(metaUpdates.at(-1)?.dirty, false)
        assert.equal(state.activeGuard, null)
        assert.equal(guardEvents.at(-1), 'cleared')
      },
    )
  } finally {
    sidebarSlot.remove()
  }
})

test('<Screen> forwards tabStatusTone/Label, clears via null, updates while hidden in <Activity>', async () => {
  const metaUpdates: ScreenTabMetaUpdate[] = []
  let setBackgroundStatus: ((next: { tone: StatusLightTone | null; label?: string }) => void) | null = null

  function LiveStatusScreen({
    initialTone,
    initialLabel,
  }: {
    initialTone: StatusLightTone | null
    initialLabel?: string
  }) {
    const [status, setStatus] = React.useState<{ tone: StatusLightTone | null; label?: string }>({
      tone: initialTone,
      label: initialLabel,
    })
    setBackgroundStatus = setStatus
    return e(
      Screen,
      { title: 'Terminal', tabTitle: 'bash', tabStatusTone: status.tone, tabStatusLabel: status.label },
      e('div', null, status.tone ?? 'idle'),
    )
  }

  const renderHost = (mode: 'visible' | 'hidden', active: boolean) => (
    <ScreenHostContext.Provider
      value={{ hosted: true, multiDocHosted: true, active, onTabMetaChange: (meta) => metaUpdates.push(meta) }}
    >
      <Activity mode={mode}>
        <LiveStatusScreen initialTone="working" initialLabel="工作中" />
      </Activity>
    </ScreenHostContext.Provider>
  )

  await withMountedRoot(renderHost('visible', true), async ({ rerender }) => {
    assert.equal(metaUpdates.length, 1)
    assert.equal(metaUpdates[0]?.statusTone, 'working')
    assert.equal(metaUpdates[0]?.statusLabel, '工作中')

    await rerender(renderHost('hidden', false))
    assert.equal(metaUpdates.length, 1, 'hiding Activity must preserve statusTone without re-pushing')

    await actRender(() => setBackgroundStatus?.({ tone: 'done', label: '已完成' }))
    assert.equal(metaUpdates.at(-1)?.statusTone, 'done')
    assert.equal(metaUpdates.at(-1)?.statusLabel, '已完成')

    await actRender(() => setBackgroundStatus?.({ tone: null, label: undefined }))
    assert.equal(metaUpdates.at(-1)?.statusTone, null)
    assert.equal(metaUpdates.at(-1)?.statusLabel, undefined)

    await rerender(renderHost('visible', true))
    assert.equal(metaUpdates.at(-1)?.statusTone, null)
  })
})

test('TabSwitcherDialog semantic groups: threshold, subtitles, group actions, search, nav', async () => {
  const events: string[] = []
  const items: TabStripItem[] = [
    { key: 'c/1', label: 'Chat One', icon: 'message-square', subtitle: 'Assistant' },
    { key: 'c/2', label: 'Chat Two', icon: 'message-square', subtitle: 'Coder' },
    { key: 'n/1', label: 'arch.md', icon: 'file-text', subtitle: 'Notes · docs' },
    { key: 'n/2', label: 'plan.md', icon: 'file-text', subtitle: 'Notes · docs' },
    { key: 's/1', label: 'Models', icon: 'key' },
  ]
  const groups = [
    {
      id: 'conversations',
      label: 'Conversations',
      icon: 'message-square' as const,
      itemKeys: ['c/1', 'c/2'],
      onCloseGroup: () => events.push('closeGroup:conversations'),
    },
    {
      id: 'notes',
      label: 'Notes',
      icon: 'book-open' as const,
      itemKeys: ['n/1', 'n/2'],
      directoryLabel: 'Directory',
      onOpenDirectory: () => events.push('dir:notes'),
      onCloseGroup: () => events.push('closeGroup:notes'),
    },
    {
      id: 'settings',
      label: 'Settings',
      icon: 'settings' as const,
      itemKeys: ['s/1'],
      onCloseGroup: () => events.push('closeGroup:settings'),
    },
  ]

  const baseProps = {
    open: true,
    inline: true,
    onOpenChange: (next: boolean) => events.push(`open:${next}`),
    activeKey: 'c/1',
    groups,
    groupThreshold: 4,
    onActivate: (key: string) => events.push(`activate:${key}`),
    onClose: (key: string) => events.push(`close:${key}`),
  }

  await withMountedRoot(
    e(TabSwitcherDialog, { ...baseProps, items: items.slice(0, 3) }),
    async ({ host, rerender }) => {
    assert.equal(host.querySelectorAll('.helmx-tab-switcher-group-header').length, 0)

    await rerender(
      e(TabSwitcherDialog, {
        ...baseProps,
        items,
        searchThreshold: 5,
        getGroupedItemSubtitle: (item) => (item.key.startsWith('n/') ? 'docs' : item.subtitle),
      }),
    )

    const groupIds = Array.from(host.querySelectorAll<HTMLElement>('.helmx-tab-switcher-group')).map((el) =>
      el.getAttribute('data-group-id'),
    )
    assert.deepEqual(groupIds, ['conversations', 'notes', 'settings'])
    assert.equal(host.querySelector('[data-tab-key="n/1"] .helmx-tab-switcher-subtitle')?.textContent, 'docs')

    assert.ok(host.querySelector('[data-group-id="conversations"] .helmx-tab-switcher-group-close') !== null)
    assert.ok(host.querySelector('[data-group-id="notes"] .helmx-tab-switcher-group-close') !== null)
    assert.ok(host.querySelector('[data-group-id="settings"] .helmx-tab-switcher-group-close') === null)

    await actClick(host.querySelector('[data-group-id="notes"] .helmx-tab-switcher-group-close'))
    assert.deepEqual(events, ['closeGroup:notes'])

    events.length = 0
    const dirBtn = host.querySelector<HTMLButtonElement>('[data-group-id="notes"] .helmx-tab-switcher-group-dir-btn')!
    assert.equal(dirBtn.textContent?.trim(), 'Directory')
    await actClick(dirBtn)
    assert.deepEqual(events, ['dir:notes', 'open:false'])

    events.length = 0
    const dialogContent = host.querySelector<HTMLElement>('.helmx-tab-switcher')!
    await actKey(dialogContent, 'ArrowDown')
    await actKey(dialogContent, 'ArrowDown')
    await actKey(dialogContent, 'Enter')
    assert.deepEqual(events, ['activate:n/1', 'open:false'])

    const searchInput = host.querySelector<HTMLInputElement>('.helmx-tab-switcher-search input')!
    assert.ok(searchInput !== null)
    await actType(searchInput, 'md')
    assert.equal(host.querySelectorAll('.helmx-tab-switcher-group-close').length, 0)
  })
})

test('TabSwitcherDialog forwards portalContainer and onCloseAutoFocus to Radix dialog', async () => {
  const portalTarget = document.createElement('div')
  portalTarget.className = 'custom-portal-shell'
  document.body.appendChild(portalTarget)
  let closeAutoFocusCalls = 0
  const mk = (open: boolean) =>
    e(TabSwitcherDialog, {
      open,
      onOpenChange: () => {},
      portalContainer: portalTarget,
      onCloseAutoFocus: (event: Event) => {
        event.preventDefault()
        closeAutoFocusCalls += 1
      },
      items: [{ key: 'c/1', label: 'Topic 1' }],
      activeKey: 'c/1',
      onActivate: () => {},
    })

  try {
    await withMountedRoot(mk(true), async ({ rerender }) => {
      assert.ok(portalTarget.querySelector('.helmx-tab-switcher') !== null)
      await rerender(mk(false))
      await flushMacrotask(0)
      assert.ok(closeAutoFocusCalls >= 1)
    })
  } finally {
    portalTarget.remove()
  }
})

test('TabSwitcherDialog keyboard: unified Enter, Delete/Backspace close, combobox activeDesc', async () => {
  const restoreViewport = mockViewport({ coarse: false, width: 1280 })
  const activated: string[] = []
  const closed: string[] = []
  const items: TabStripItem[] = [
    { key: 'home', label: 'Home', fixed: true },
    { key: 't1', label: 'Alpha' },
    { key: 't2', label: 'Beta' },
    { key: 't3', label: 'Gamma' },
    { key: 't4', label: 'Delta' },
    { key: 't5', label: 'Epsilon' },
  ]

  try {
    await withMountedRoot(
      e(TabSwitcherDialog, {
        open: true,
        onOpenChange: () => {},
        items,
        activeKey: 't1',
        onActivate: (k) => activated.push(k),
        onClose: (k) => closed.push(k),
      }),
      async () => {
        const dialog = document.body.querySelector<HTMLElement>('.helmx-tab-switcher[role="dialog"]')!
        const searchInput = dialog.querySelector<HTMLInputElement>('.helmx-tab-switcher-search input')!
        assert.equal(searchInput.getAttribute('role'), 'combobox')
        const activeDescId = searchInput.getAttribute('aria-activedescendant')
        assert.ok(activeDescId !== null && activeDescId.length > 0)
        assert.equal(document.getElementById(activeDescId)?.getAttribute('data-tab-key'), 't1')

        await actKey(searchInput, 'ArrowDown')
        const nextDescId = searchInput.getAttribute('aria-activedescendant') ?? ''
        assert.equal(document.getElementById(nextDescId)?.getAttribute('data-tab-key'), 't2')
        await actKey(searchInput, 'Delete')
        assert.deepEqual(closed, ['t2'])

        await actKey(searchInput, 'Home')
        await actKey(searchInput, 'Backspace')
        assert.deepEqual(closed, ['t2'])

        await actKey(searchInput, 'ArrowDown')
        await actKey(searchInput, 'ArrowDown')
        await actKey(searchInput, 'ArrowDown')
        const firstRowBtn = dialog.querySelector<HTMLButtonElement>('.helmx-tab-switcher-item')!
        await actRender(() => firstRowBtn.focus())
        await actKey(firstRowBtn, 'Enter')
        assert.deepEqual(activated, ['t3'], 'Enter inside list activates highlighted item')
      },
    )
  } finally {
    restoreViewport()
  }
})

test('horizontal swipe primitives are exported in UI_SHARED_EXPORTS and TabSwitcherDialog switches modes by swipe', async () => {
  const {
    HORIZONTAL_SWIPE_EDGE_GUARD_PX,
    beginHorizontalSwipe,
    moveHorizontalSwipe,
    endHorizontalSwipe,
    resolveAdjacentSwipeValue,
    isHorizontalSwipeExcludedTarget,
    useHorizontalSwipe,
    useTabSwipe,
  } = await import('../src/index.js')

  assert.equal(typeof useHorizontalSwipe, 'function')
  assert.equal(typeof useTabSwipe, 'function')
  assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('useHorizontalSwipe'))
  assert.ok((UI_SHARED_EXPORTS as readonly string[]).includes('useTabSwipe'))

  // Pure state machine & adjacent value resolver
  assert.equal(resolveAdjacentSwipeValue(['tabs', 'activity'], 'tabs', 'left'), 'activity')
  assert.equal(resolveAdjacentSwipeValue(['tabs', 'activity'], 'tabs', 'right'), null)
  assert.equal(resolveAdjacentSwipeValue(['tabs', 'activity'], 'activity', 'right'), 'tabs')
  assert.equal(resolveAdjacentSwipeValue(['tabs', 'activity'], 'activity', 'left'), null)

  assert.equal(
    beginHorizontalSwipe({
      x: HORIZONTAL_SWIPE_EDGE_GUARD_PX - 1,
      y: 200,
      timeMs: 0,
      viewportWidth: 390,
      canSwipeLeft: true,
      canSwipeRight: true,
    }),
    null,
  )
  let sess = beginHorizontalSwipe({
    x: 260,
    y: 200,
    timeMs: 0,
    viewportWidth: 390,
    canSwipeLeft: true,
    canSwipeRight: false,
  })!
  sess = moveHorizontalSwipe(sess, { x: 240, y: 202, timeMs: 30 })
  assert.equal(sess.phase, 'locked')
  assert.equal(sess.direction, 'left')
  assert.equal(endHorizontalSwipe(sess, { x: 200, y: 203, timeMs: 90, hasNonCollapsedSelection: false }), 'left')
  assert.equal(endHorizontalSwipe(sess, { x: 200, y: 203, timeMs: 90, hasNonCollapsedSelection: true }), null)

  const boundary = document.createElement('div')
  const ignored = document.createElement('div')
  ignored.setAttribute('data-swipe-ignore', 'true')
  const child = document.createElement('span')
  ignored.appendChild(child)
  boundary.appendChild(ignored)
  assert.equal(isHorizontalSwipeExcludedTarget(child, boundary), true)

  const swipe = (target: EventTarget, points: Array<[number, number]>, startMs: number): void => {
    const mkTouch = (x: number, y: number) => ({ identifier: 1, clientX: x, clientY: y, target }) as unknown as Touch
    const [sx, sy] = points[0]!
    const startTouch = mkTouch(sx, sy)
    const startEv = new TouchEvent('touchstart', {
      bubbles: true,
      cancelable: true,
      touches: [startTouch],
      changedTouches: [startTouch],
    })
    Object.defineProperty(startEv, 'timeStamp', { value: startMs })
    target.dispatchEvent(startEv)
    for (let i = 1; i < points.length; i += 1) {
      const [x, y] = points[i]!
      const moveTouch = mkTouch(x, y)
      const ev = new TouchEvent('touchmove', {
        bubbles: true,
        cancelable: true,
        touches: [moveTouch],
        changedTouches: [moveTouch],
      })
      Object.defineProperty(ev, 'timeStamp', { value: startMs + i * 20 })
      target.dispatchEvent(ev)
    }
    const [ex, ey] = points[points.length - 1]!
    const endEv = new TouchEvent('touchend', {
      bubbles: true,
      cancelable: true,
      changedTouches: [mkTouch(ex, ey)],
    })
    Object.defineProperty(endEv, 'timeStamp', { value: startMs + points.length * 20 })
    target.dispatchEvent(endEv)
  }

  const restoreViewport = mockViewport({ coarse: true, width: 390 })
  try {
    function ModeHarness({ swipeModes = true }: { swipeModes?: boolean }): React.ReactElement {
      const [mode, setMode] = React.useState<'tabs' | 'activity'>('tabs')
      return e(TabSwitcherDialog, {
        open: true,
        inline: true,
        onOpenChange: () => {},
        modes: [
          { id: 'tabs', label: 'Tabs', count: 1 },
          { id: 'activity', label: 'Activity', count: 2 },
        ],
        activeMode: mode,
        onModeChange: (next) => setMode(next as 'tabs' | 'activity'),
        swipeModes,
        customBody: mode === 'activity' ? e('div', { 'data-testid': 'activity-body' }, 'Activity Body') : undefined,
        items: [{ key: 'c/1', label: 'Topic 1' }],
        activeKey: 'c/1',
        onActivate: () => {},
      })
    }

    await withMountedRoot(e(ModeHarness), async ({ host, rerender }) => {
      const body = host.querySelector<HTMLElement>('.helmx-tab-switcher-body')!
      assert.ok(host.querySelector('[data-testid="activity-body"]') === null)

      // Swipe left on Tabs -> switches to Activity
      await actRender(() => swipe(body, [[280, 260], [258, 261], [200, 262]], 100))
      assert.ok(host.querySelector('[data-testid="activity-body"]') !== null)

      // Swipe right on Activity -> switches back to Tabs
      const actBody = host.querySelector<HTMLElement>('[data-testid="activity-body"]')!
      await actRender(() => swipe(actBody, [[110, 260], [134, 261], [190, 262]], 300))
      assert.ok(host.querySelector('[data-testid="activity-body"]') === null)

      // swipeModes={false} disables horizontal swipe
      await rerender(e(ModeHarness, { swipeModes: false }))
      await actRender(() => swipe(body, [[280, 260], [258, 261], [200, 262]], 500))
      assert.ok(host.querySelector('[data-testid="activity-body"]') === null)
    })
  } finally {
    restoreViewport()
  }
})
