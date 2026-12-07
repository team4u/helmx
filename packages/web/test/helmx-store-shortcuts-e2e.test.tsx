import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, afterEach, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import type { PluginUiContribution } from '@helmx/protocol'
import { waitForCondition } from './helpers/dom-harness.js'
import { findVisibleComposerEditor, readComposerText, typeComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import {
  createShortcutsAppHarness,
  dispatchWindowKey,
  makeShortcutConversation,
  modInit,
} from './helpers/shortcuts-harness.js'
import { isElementVisibleInDocument } from '../src/lib/dom-visibility.js'
import { isApplePlatform, type HelmxShortcutDetail } from '../src/shell/shortcuts-model.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { createRoot } = await import('react-dom/client')
const { App } = await import('../src/App.js')

const harness = createShortcutsAppHarness(createRoot, App)

describe('helmx-store-shortcuts-e2e', () => {
  afterEach(() => {
    harness.cleanup()
  }, { timeout: 60_000 })

  test('App end-to-end: Mod+Shift+O on multi-profile standby toggles profile picker, navigates with arrows/Enter, migrates draft, and replaces history', { timeout: 60_000 }, async () => {
    await harness.mountApp(
      '#/a/assistant',
      () =>
        findVisibleComposerEditor(
          harness.getHost()!,
          '[data-helmx-panel="primary"] .agent-standby-pane[data-agent="assistant"] textarea.composer-textarea[data-composer-draft-managed="true"]',
        ) !== null &&
        harness.getHost()?.querySelector('button.agent-standby-profile-trigger') !== null,
      {
        profiles: [
          { id: 'assistant', name: 'Assistant' },
          { id: 'coder', name: 'Coder', nodeId: 'remote-1', cwd: '/remote/repo' },
        ],
        conversations: [],
      },
    )

    const host = harness.getHost()!
    const primaryPane = host.querySelector<HTMLElement>('[data-helmx-panel="primary"]')!
    const editor = await waitForComposerEditor(primaryPane)
    assert.ok(editor !== null)
    await typeComposerText(editor, 'keep draft across picker')
    assert.equal(readComposerText(editor), 'keep draft across picker')

    const historyLenBefore = window.history.length

    const evOpen = dispatchWindowKey({ ...modInit('O'), shiftKey: true }, editor)
    assert.equal(evOpen.defaultPrevented, true)
    await waitForCondition(() => document.querySelector('.agent-standby-profile-popover') !== null)
    assert.ok(document.querySelector('.agent-standby-profile-popover') !== null, 'Mod+Shift+O opens profile picker')

    const evClose = dispatchWindowKey({ ...modInit('O'), shiftKey: true }, document.activeElement ?? undefined)
    assert.equal(evClose.defaultPrevented, true)
    await waitForCondition(() => document.querySelector('.agent-standby-profile-popover') === null && document.activeElement === editor)
    assert.ok(document.querySelector('.agent-standby-profile-popover') === null, 'second Mod+Shift+O closes profile picker')
    assert.ok(document.activeElement === editor, 'closing profile picker returns focus to composer')

    dispatchWindowKey({ ...modInit('O'), shiftKey: true }, editor)
    await waitForCondition(() => document.querySelector('.agent-standby-profile-popover') !== null)
    const popover = document.querySelector<HTMLElement>('.agent-standby-profile-popover')!
    assert.ok(popover !== null)
    await act(async () => {
      (document.activeElement ?? popover).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    await act(async () => {
      (document.activeElement ?? popover).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => {
      const ta = findVisibleComposerEditor(
        primaryPane,
        '.agent-standby-pane[data-agent="coder"] textarea.composer-textarea[data-composer-draft-managed="true"]',
      )
      return document.querySelector('.agent-standby-profile-popover') === null && window.location.hash === '#/a/coder' && ta !== null && document.activeElement === ta
    })

    assert.ok(document.querySelector('.agent-standby-profile-popover') === null)
    assert.equal(window.location.hash, '#/a/coder')
    assert.equal(window.history.length, historyLenBefore, 'switching standby profile replaces history instead of pushing')
    const coderEditor = findVisibleComposerEditor(
      primaryPane,
      '.agent-standby-pane[data-agent="coder"] textarea.composer-textarea[data-composer-draft-managed="true"]',
    )!
    assert.ok(coderEditor !== null)
    assert.equal(readComposerText(coderEditor), 'keep draft across picker', 'draft migrates to coder standby')
    assert.ok(document.activeElement === coderEditor, 'focus lands in coder standby composer')
  })

  test('App end-to-end: Mod+I, New Topic focus, Chinese IME keyCode 229 and Ctrl+; across primary/split/drawer/standby (shared App)', { timeout: 60_000 }, async () => {
    const imeUi: PluginUiContribution[] = [
      {
        pluginId: 'ext:plan-like',
        surface: 'commandPalette',
        spec: {
          id: 'toggle-mode',
          title: { en: 'Toggle Plan mode', 'zh-CN': '切换计划模式' },
          shortcut: 'Ctrl+.',
          actionId: 'toggle',
          scope: {},
        },
      },
    ]
    await harness.mountApp(
      '#/c/1?right=c/2',
      () =>
        harness.getHost()?.querySelector('[data-helmx-panel="primary"] [data-composer-draft-managed="true"]') !== null &&
        harness.getHost()?.querySelector('[data-helmx-panel="split"] [data-composer-draft-managed="true"]') !== null,
      {
        profiles: [
          { id: 'assistant', name: 'Assistant' },
          { id: 'coder', name: 'Coder' },
        ],
        conversations: [
          makeShortcutConversation(1, { status: 'idle', title: 'Primary conv', profileId: 'assistant', cwd: '/repo-one', updatedAt: 500 }),
          makeShortcutConversation(2, { status: 'idle', title: 'Split conv', profileId: 'assistant', cwd: '/repo-two' }),
          makeShortcutConversation(3, { status: 'idle', title: 'Drawer conv', profileId: 'assistant', cwd: '/repo-three' }),
        ],
        ui: imeUi,
      },
    )

    const host = harness.getHost()!
    const primaryPane = host.querySelector<HTMLElement>('[data-helmx-panel="primary"]')!
    const splitPane = host.querySelector<HTMLElement>('[data-helmx-panel="split"]')!
    const primaryTa = primaryPane.querySelector<HTMLElement>('[data-composer-draft-managed="true"]')!
    const splitTa = splitPane.querySelector<HTMLElement>('[data-composer-draft-managed="true"]')!
    const primaryPlusTrigger = primaryPane.querySelector<HTMLButtonElement>('button.composer-plus-trigger')!
    assert.ok(primaryTa !== null && splitTa !== null && primaryPlusTrigger !== null)
    assert.ok(primaryPlusTrigger.title.includes('Ctrl+;'), 'plus trigger title advertises Ctrl+;')

    // ---- 1. Mod+I focus across primary, split, drawer, Activity-hidden, and Cmd+K ----
    primaryTa.blur()
    const evPrimaryI = dispatchWindowKey(modInit('i'))
    assert.equal(evPrimaryI.defaultPrevented, true)
    assert.ok(document.activeElement === primaryTa, 'Mod+I focuses primary conversation textarea')

    await act(async () => {
      splitPane.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    })
    splitTa.blur()
    const evSplitI = dispatchWindowKey(modInit('i'))
    assert.equal(evSplitI.defaultPrevented, true)
    assert.ok(document.activeElement === splitTa, 'Mod+I focuses split conversation textarea')
    assert.ok(document.activeElement !== primaryTa)

    // Ctrl+; on split panel (using IME keyCode 229 Semicolon)
    const firstEnabledPlusMenuItem = (menu: HTMLElement): HTMLElement | null =>
      menu.querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled]):not([aria-disabled="true"])')
    const waitPlusMenuOpen = () =>
      waitForCondition(() => {
        const menu = document.querySelector<HTMLElement>('.composer-plus-menu')
        const item = menu ? firstEnabledPlusMenuItem(menu) : null
        return item !== null && document.activeElement === item
      })
    const waitPlusMenuClosed = (expectedFocus: HTMLElement) =>
      waitForCondition(() => document.querySelectorAll('.composer-plus-menu').length === 0 && document.activeElement === expectedFocus)

    splitTa.focus()
    const splitTrigger = splitPane.querySelector<HTMLButtonElement>('button.composer-plus-trigger')!
    const evSplitOpen = dispatchWindowKey({ key: 'Process', code: 'Semicolon', keyCode: 229, ctrlKey: true, isComposing: false }, splitTa)
    assert.equal(evSplitOpen.defaultPrevented, true)
    await waitPlusMenuOpen()
    let menus = [...document.querySelectorAll<HTMLElement>('.composer-plus-menu')]
    assert.equal(menus.length, 1, 'split Ctrl+; opens split + menu')
    assert.ok(document.activeElement === firstEnabledPlusMenuItem(menus[0]!))
    assert.ok(document.activeElement !== splitTrigger)
    dispatchWindowKey({ key: ';', ctrlKey: true }, document.activeElement ?? window)
    await waitPlusMenuClosed(splitTa)
    assert.ok(document.activeElement === splitTa, 'closing split + menu returns focus to split textarea')

    // Return to primary, open conversation #3 in right stage -> test Mod+I & Ctrl+; & inline workbench surface toggle
    await act(async () => {
      primaryPane.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    })
    window.history.replaceState(null, '', '#/c/1?right=c/3')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => {
      const pane3 = host.querySelector<HTMLElement>('[data-helmx-panel="split"]')
      return pane3?.textContent?.includes('Drawer conv') === true && pane3.querySelector('[data-composer-draft-managed="true"]') !== null
    })
    const rightPane3 = host.querySelector<HTMLElement>('[data-helmx-panel="split"]')!
    const rightFrame3 = rightPane3.querySelector<HTMLElement>('.right-stage-frame[data-right-frame-visible="true"]')!
    const drawerTa = rightFrame3.querySelector<HTMLElement>('[data-composer-draft-managed="true"]')!
    const drawerTrigger = rightFrame3.querySelector<HTMLButtonElement>('button.composer-plus-trigger')!
    await act(async () => {
      rightPane3.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    })
    drawerTa.blur()
    const evDrawerI = dispatchWindowKey(modInit('i'))
    assert.equal(evDrawerI.defaultPrevented, true)
    assert.ok(document.activeElement === drawerTa, 'Mod+I focuses right stage conversation #3 textarea')

    const seenDrawerEvents: HelmxShortcutDetail[] = []
    const onDrawerShortcut = (ev: Event) => {
      const detail = (ev as CustomEvent<HelmxShortcutDetail>).detail
      if (detail?.action === 'toggle-plus-menu') seenDrawerEvents.push(detail)
    }
    window.addEventListener('helmx:shortcut', onDrawerShortcut)
    try {
      drawerTa.focus()
      const evDrawerOpen = dispatchWindowKey({ key: ';', ctrlKey: true }, drawerTa)
      assert.equal(evDrawerOpen.defaultPrevented, true)
      await waitPlusMenuOpen()
      assert.deepEqual(seenDrawerEvents[0], {
        action: 'toggle-plus-menu',
        panel: 'split',
      })
      menus = [...document.querySelectorAll<HTMLElement>('.composer-plus-menu')]
      assert.equal(menus.length, 1, 'right conversation Ctrl+; opens exactly one + menu')
      assert.ok(document.activeElement !== drawerTrigger)
      dispatchWindowKey({ key: ';', ctrlKey: true }, document.activeElement ?? window)
      await waitPlusMenuClosed(drawerTa)

      // Mod+J losslessly collapses the right stage without wiping #3 (kept alive hidden on desktop), and re-pressing expands it back
      dispatchWindowKey(modInit('j'))
      await waitForCondition(() => host.querySelector('[data-helmx-panel="split"]:not([hidden])') === null)
      const countBeforeCollapse = seenDrawerEvents.length
      dispatchWindowKey(modInit('j'))
      await waitForCondition(() =>
        host.querySelector('[data-helmx-panel="split"]:not([hidden])') !== null &&
        host.querySelector('.right-stage-conv-frame [data-composer-draft-managed="true"]') !== null,
      )
      assert.equal(seenDrawerEvents.length, countBeforeCollapse)
    } finally {
      window.removeEventListener('helmx:shortcut', onDrawerShortcut)
    }

    // Close right stage, navigate primary to #/c/2 -> Mod+I skips hidden #/c/1, Cmd+K Focus message input works
    window.history.replaceState(null, '', '#/c/2')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() =>
      host.querySelector('[data-helmx-panel="split"]') === null &&
      [...primaryPane.querySelectorAll<HTMLElement>('[data-composer-draft-managed="true"]')]
        .some((ta) => ta !== primaryTa && ta.closest('.helmx-pane')?.getAttribute('style')?.includes('none') !== true),
    )
    const conv2Ta = [...primaryPane.querySelectorAll<HTMLElement>('[data-composer-draft-managed="true"]')]
      .find((ta) => ta.closest('.helmx-pane')?.getAttribute('style')?.includes('none') !== true)!
    conv2Ta.blur()
    dispatchWindowKey(modInit('i'))
    assert.ok(document.activeElement === conv2Ta, 'Mod+I focuses visible conversation #2 and skips hidden Activity #1')

    // Primary panel Ctrl+; open & close
    const evPrimaryOpen = dispatchWindowKey({ key: ';', ctrlKey: true }, conv2Ta)
    assert.equal(evPrimaryOpen.defaultPrevented, true)
    await waitPlusMenuOpen()
    dispatchWindowKey({ key: ';', ctrlKey: true }, document.activeElement ?? window)
    await waitPlusMenuClosed(conv2Ta)

    dispatchWindowKey(modInit('k'))
    await waitForCondition(() =>
      [...document.querySelectorAll<HTMLButtonElement>('.palette-listbox [data-idx].nav-item')]
        .some((btn) => btn.textContent?.includes('Focus message input')),
    )
    const focusCmdRow = [...document.querySelectorAll<HTMLButtonElement>('.palette-listbox [data-idx].nav-item')]
      .find((btn) => btn.textContent?.includes('Focus message input'))!
    await act(async () => {
      focusCmdRow.click()
    })
    await waitForCondition(() => document.activeElement === conv2Ta)
    assert.ok(document.activeElement === conv2Ta, 'CommandPalette Focus message input focuses active composer')

    // ---- 2. New Topic focuses standby textarea + Ctrl+; on standby + Overview IME keyCode 229 ----
    const evNewTopic = dispatchWindowKey({ ...modInit('O'), shiftKey: true }, conv2Ta)
    assert.equal(evNewTopic.defaultPrevented, true)
    await waitForCondition(() => {
      const ta = primaryPane.querySelector<HTMLElement>('.agent-standby-pane [data-composer-draft-managed="true"]')
      return ta !== null && document.activeElement === ta
    })
    const standbyTa = primaryPane.querySelector<HTMLElement>('.agent-standby-pane [data-composer-draft-managed="true"]')!
    const standbyTrigger = primaryPane.querySelector<HTMLButtonElement>('.agent-standby-pane button.composer-plus-trigger')!
    const evStandbyOpen = dispatchWindowKey({ key: ';', ctrlKey: true }, standbyTa)
    assert.equal(evStandbyOpen.defaultPrevented, true)
    await waitPlusMenuOpen()
    assert.equal(document.querySelectorAll('.composer-plus-menu').length, 1, 'standby Ctrl+; ignores hidden Activity')
    assert.ok(document.activeElement !== standbyTrigger)
    dispatchWindowKey({ key: ';', ctrlKey: true }, document.activeElement ?? window)
    await waitPlusMenuClosed(standbyTa)

    window.history.replaceState(null, '', '#/overview')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => primaryPane.querySelector('.overview-search-box input') !== null && host.querySelector('button.sidebar-new-topic-btn') !== null)

    // IME keyCode 229 inside Overview search input
    const overviewSearch = primaryPane.querySelector<HTMLInputElement>('.overview-search-box input')!
    overviewSearch.focus()
    const evPlain229InInput = dispatchWindowKey({ key: 'Process', code: 'Slash', keyCode: 229, isComposing: false }, overviewSearch)
    assert.equal(evPlain229InInput.defaultPrevented, false, 'plain keyCode 229 inside visible input must not be swallowed')
    const seenShortcuts: HelmxShortcutDetail[] = []
    const onShortcut = (ev: Event) => {
      seenShortcuts.push((ev as CustomEvent<HelmxShortcutDetail>).detail)
    }
    window.addEventListener('helmx:shortcut', onShortcut)
    try {
      const evComposingModSlash = dispatchWindowKey({ ...modInit('Process'), code: 'Slash', keyCode: 229, isComposing: true }, overviewSearch)
      assert.equal(evComposingModSlash.defaultPrevented, false, 'isComposing: true blocks Mod+/')
      const evImeModSlash = dispatchWindowKey({ ...modInit('Process'), code: 'Slash', keyCode: 229, isComposing: false }, overviewSearch)
      assert.equal(evImeModSlash.defaultPrevented, true)
      await waitForCondition(() => document.querySelector('.shortcuts-modal') !== null)
      dispatchWindowKey({ ...modInit('Process'), code: 'Slash', keyCode: 229, isComposing: false })
      await waitForCondition(() => document.querySelector('.shortcuts-modal') === null)
      // Radix returns focus to the previously focused element on the next macrotask after unmount;
      // let it settle so the later New Topic menu is not dismissed by that deferred focus hand-off.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      assert.ok(document.activeElement === overviewSearch, 'closing the shortcuts modal must return focus to the search input')
      const beforeDot = seenShortcuts.length
      const evImeCtrlDot = dispatchWindowKey({ key: 'Process', code: 'Period', keyCode: 229, ctrlKey: true, isComposing: false }, overviewSearch)
      assert.equal(evImeCtrlDot.defaultPrevented, true)
      assert.deepEqual(seenShortcuts.slice(beforeDot), [
        { action: 'run-plugin-command', panel: 'primary', pluginId: 'ext:plan-like', commandId: 'toggle-mode' },
      ])
    } finally {
      window.removeEventListener('helmx:shortcut', onShortcut)
    }

    // Sidebar multi-profile dropdown -> Coder standby
    const sidebarNewBtn = host.querySelector<HTMLButtonElement>('button.sidebar-new-topic-btn')!
    await act(async () => {
      sidebarNewBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((el) => el.textContent?.includes('Coder')))
    await act(async () => {
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes('Coder'))!.click()
    })
    await waitForCondition(() => {
      const ta = primaryPane.querySelector<HTMLElement>('.agent-standby-pane[data-agent="coder"] [data-composer-draft-managed="true"]')
      return ta !== null && document.activeElement === ta
    })

    // Overview multi-profile dropdown -> Assistant standby
    window.history.replaceState(null, '', '#/overview')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => primaryPane.querySelector('button.overview-newtopic-btn') !== null)
    await act(async () => {
      primaryPane.querySelector<HTMLButtonElement>('button.overview-newtopic-btn')!.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((el) => el.textContent?.includes('Assistant')))
    await act(async () => {
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes('Assistant'))!.click()
    })
    await waitForCondition(() => {
      const ta = primaryPane.querySelector<HTMLElement>('.agent-standby-pane[data-agent="assistant"] [data-composer-draft-managed="true"]')
      return ta !== null && document.activeElement === ta
    })

    // Cmd+K Open agent: Coder -> standby textarea focused
    window.history.replaceState(null, '', '#/overview')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => primaryPane.querySelector('.overview-search-box input') !== null)
    const search2 = primaryPane.querySelector<HTMLInputElement>('.overview-search-box input')!
    search2.focus()
    dispatchWindowKey(modInit('k'), search2)
    await waitForCondition(() =>
      document.querySelector('.palette-modal') !== null &&
      [...document.querySelectorAll<HTMLButtonElement>('.palette-listbox [data-idx].nav-item')]
        .some((o) => o.textContent?.includes('Open agent: Coder')),
    )
    const modal = document.querySelector<HTMLElement>('.palette-modal')!
    const allOpts = [...document.querySelectorAll<HTMLButtonElement>('.palette-listbox [data-idx].nav-item')]
    const coderOptIdx = allOpts.findIndex((o) => o.textContent?.includes('Open agent: Coder'))
    for (let i = 0; i < coderOptIdx; i++) {
      await act(async () => {
        modal.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      })
    }
    await act(async () => {
      modal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => {
      const ta = primaryPane.querySelector<HTMLElement>('.agent-standby-pane[data-agent="coder"] [data-composer-draft-managed="true"]')
      return ta !== null && document.activeElement === ta
    })
  })

  test('App end-to-end: Alt+ArrowDown / Alt+ArrowUp walk the sidebar working set into the composer, rows rove with arrows and Mod+Enter opens the split', { timeout: 60_000 }, async () => {
    await harness.mountApp(
      '#/c/2',
      () =>
        harness.getHost()?.querySelectorAll('.sidebar-overview-sections .nav-open').length === 3 &&
        harness.getHost()?.querySelector('[data-helmx-panel="primary"] [data-composer-draft-managed="true"]') !== null,
      {
        conversations: [
          makeShortcutConversation(1, { title: 'First topic', updatedAt: 1 }),
          makeShortcutConversation(2, { title: 'Second topic', updatedAt: 2 }),
          makeShortcutConversation(3, { title: 'Third topic', updatedAt: 3 }),
        ],
      },
    )

    const host = harness.getHost()!
    // Conversation panes are kept alive per conversation (<Activity>), so the hidden previous composer stays in the
    // DOM: always address the visible composer of the primary panel (or the one that currently owns focus).
    const visibleComposer = (): HTMLElement | null =>
      Array.from(host.querySelectorAll<HTMLElement>('[data-helmx-panel="primary"] [data-composer-draft-managed="true"]')).find(
        (el) => isElementVisibleInDocument(el),
      ) ?? null
    const activeComposer = (): HTMLElement => {
      const el = document.activeElement
      assert.ok(el instanceof HTMLElement && el.getAttribute('data-composer-draft-managed') === 'true', `focus must sit in a visible composer (got ${el?.className})`)
      return el
    }
    const rows = (): HTMLButtonElement[] => Array.from(host.querySelectorAll<HTMLButtonElement>('.sidebar-overview-sections .nav-open'))
    // Fresh reads per call so `assert.ok` narrowing never pins a stale literal on later assertions.
    const hash = (): string => window.location.hash
    const tabIndexOf = (el: HTMLElement): number => el.tabIndex

    // Working-set display order is updatedAt-descending: the active #2 walks to #1 (down) and #3 (up) without wrap-around.
    await act(async () => {
      visibleComposer()?.focus()
    })
    assert.ok(document.activeElement === visibleComposer())
    const evDown = dispatchWindowKey({ key: 'ArrowDown', altKey: true }, activeComposer())
    assert.ok(evDown.defaultPrevented === true)
    await waitForCondition(() => hash() === '#/c/1' && document.activeElement === visibleComposer())
    assert.ok(hash() === '#/c/1')
    assert.ok(document.activeElement === visibleComposer(), 'switching with Alt+ArrowDown hands focus to the new composer')

    const evEnd = dispatchWindowKey({ key: 'ArrowDown', altKey: true }, activeComposer())
    assert.ok(evEnd.defaultPrevented === false)
    assert.ok(hash() === '#/c/1', 'no wrap past the last conversation')

    dispatchWindowKey({ key: 'ArrowUp', altKey: true }, activeComposer())
    await waitForCondition(() => hash() === '#/c/2' && document.activeElement === visibleComposer())
    dispatchWindowKey({ key: 'ArrowUp', altKey: true }, activeComposer())
    await waitForCondition(() => hash() === '#/c/3' && document.activeElement === visibleComposer())
    const evTop = dispatchWindowKey({ key: 'ArrowUp', altKey: true }, activeComposer())
    assert.ok(evTop.defaultPrevented === false)
    assert.ok(hash() === '#/c/3', 'no wrap before the first conversation')
    // Alt+Arrow browsing reuses a single preview slot: c/2 stays pinned and c/1 was replaced by preview c/3.
    const browsedTabs = Array.from(host.querySelectorAll<HTMLElement>('.workspace-tab-bar .helmx-tab-strip-item[data-tab-key]')).map((el) => [
      el.getAttribute('data-tab-key'),
      el.getAttribute('data-preview') === 'true',
    ])
    assert.deepEqual(browsedTabs, [['c/2', false], ['c/3', true]])

    // Roving: the active row (#3, first in display order) is the single Tab stop of the working set.
    const [third, second, first] = rows() as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement]
    assert.ok(third.textContent?.includes('Third topic') && third.getAttribute('aria-current') === 'page')
    assert.ok(tabIndexOf(third) === 0)
    assert.ok(tabIndexOf(second) === -1 && tabIndexOf(first) === -1)
    assert.ok(
      Array.from(host.querySelectorAll<HTMLButtonElement>('.sidebar-overview-sections button')).filter((button) => button.tabIndex === 0).length === 1,
      'exactly one Tab entry inside the working set (the ... triggers are reached with ArrowRight)',
    )

    // ArrowDown moves focus (and the Tab stop) to the next row; Enter opens it.
    await act(async () => {
      third.focus()
    })
    await act(async () => {
      third.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    assert.ok(document.activeElement === second)
    assert.ok(tabIndexOf(second) === 0 && tabIndexOf(third) === -1, 'the Tab stop follows the roved row')
    // Enter on a native <button> activates it (happy-dom only does this for real key presses, so drive the click).
    const evEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    await act(async () => {
      second.dispatchEvent(evEnter)
      assert.ok(evEnter.defaultPrevented === false, 'plain Enter is left to the native button activation')
      second.click()
    })
    await waitForCondition(() => hash() === '#/c/2')
    assert.ok(hash() === '#/c/2', 'Enter on a roved row opens the conversation')

    // ArrowRight reaches the row actions trigger (tabIndex -1), ArrowLeft returns to the row.
    await act(async () => {
      second.focus()
    })
    await act(async () => {
      second.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    const trigger = second.closest('.nav-item')?.querySelector<HTMLButtonElement>('.nav-item-row-actions button') ?? null
    assert.ok(trigger !== null && tabIndexOf(trigger) === -1)
    assert.ok(document.activeElement === trigger)
    await act(async () => {
      trigger!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    })
    assert.ok(document.activeElement === second)

    // Mod+Enter on a row opens that conversation in the right split.
    await act(async () => {
      first.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...(isApplePlatform() ? { metaKey: true } : { ctrlKey: true }) }),
      )
    })
    await waitForCondition(() => hash().startsWith('#/c/2?right=c%2F1'))
    assert.ok(hash().startsWith('#/c/2?right=c%2F1'), `Mod+Enter opens #1 in the right split (got ${hash()})`)

    // Alt+W closes the focused right-split tab first, then closes the focused primary tab (including macOS Option+W KeyW).
    const evCloseSplit = dispatchWindowKey({ key: 'w', code: 'KeyW', altKey: true }, document.body)
    assert.ok(evCloseSplit.defaultPrevented === true)
    await waitForCondition(() => hash() === '#/c/2')
    assert.ok(hash() === '#/c/2', 'Alt+W closes active right-split tab when split panel is focused')

    await act(async () => {
      visibleComposer()?.focus()
    })
    const evClosePrimary = dispatchWindowKey({ key: '∑', code: 'KeyW', altKey: true }, activeComposer())
    assert.ok(evClosePrimary.defaultPrevented === true)
    await waitForCondition(() => hash() === '#/c/3')
    assert.ok(hash() === '#/c/3', 'Alt+W / macOS Option+W closes active primary tab and falls back to neighbor')
  })
})
