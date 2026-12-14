import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { PluginUiContribution } from '@helmx/protocol'
import { TooltipProvider } from '@helmx/ui'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import {
  MOBILE_KEYBOARD_SHRINK_THRESHOLD_PX,
  activeMobileBottomNavTab,
  formatMobileNavTabCount,
  isSoftKeyboardEditableElement,
  isVisualViewportKeyboardOpen,
  resolveMobileConversationsJumpTarget,
} from '../src/shell/mobile-bottom-nav-model.js'
import { isSwipeExcludedTarget } from '../src/shell/mobile-drawer-gesture.js'
import { createEmptyWorkspaceTabsState, type WorkspaceTabsControllerState } from '../src/shell/workspace-tabs-model.js'
import {
  actClick,
  actKey,
  flushMacrotask,
  mountDomRoot,
  waitForCondition,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import {
  createShortcutsAppHarness,
  makeShortcutConversation,
} from './helpers/shortcuts-harness.js'

const { App } = await import('../src/App.js')
const { MobileBottomNav } = await import('../src/shell/MobileBottomNav.js')
const { MobileWorkspaceTabControls } = await import('../src/shell/MobileWorkspaceTabControls.js')
const { AppearanceMenuButton } = await import('../src/ui/AppearanceMenuButton.js')
const { AppearancePreferencesSync } = await import('../src/ui/AppearancePreferencesSync.js')
const harness = createShortcutsAppHarness(undefined, App)
const encoder = new TextEncoder()

const origMatchMedia = window.matchMedia
const origInnerWidth = window.innerWidth
const origInnerHeight = window.innerHeight
const origThemeAttr = document.documentElement.getAttribute('data-theme')
const origNotification = (globalThis as Record<string, unknown>).Notification

function setMobileViewport(width = 390, height = 844, coarse = true): void {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true })
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true, writable: true })
  window.matchMedia = ((query: string) => {
    let matches = false
    const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query)
    if (maxMatch !== null) matches = width <= Number(maxMatch[1])
    const maxHeight = /\(max-height:\s*(\d+)px\)/.exec(query)
    if (maxHeight !== null) matches = height <= Number(maxHeight[1])
    const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query)
    if (minMatch !== null) matches = width >= Number(minMatch[1])
    if (query.includes('pointer: coarse')) matches = coarse
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    } as unknown as MediaQueryList
  }) as typeof window.matchMedia
}

function swipe(target: EventTarget, points: Array<[number, number]>, startMs = 100): void {
  const mkTouch = (x: number, y: number) =>
    ({ identifier: 1, clientX: x, clientY: y, target }) as unknown as Touch
  const [sx, sy] = points[0]!
  target.dispatchEvent(
    new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [mkTouch(sx, sy)] }),
  )
  for (let i = 1; i < points.length; i += 1) {
    const [x, y] = points[i]!
    const ev = new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [mkTouch(x, y)] })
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

function sendPluginDocEvent(
  send: ((chunk: Uint8Array) => void) | undefined,
  seq: number,
  pluginId: string,
  name: string,
  value: unknown,
): void {
  send?.(
    encoder.encode(
      `event: plugin.doc.updated\ndata: ${JSON.stringify({
        seq,
        event: { type: 'plugin.doc.updated', doc: { pluginId, name, value } },
      })}\n\n`,
    ),
  )
}

let standaloneMount: MountedDomRoot | undefined

afterEach(async () => {
  if (standaloneMount) {
    await standaloneMount.unmount()
    standaloneMount = undefined
  }
  document.documentElement.removeAttribute('data-helmx-keyboard-open')
  delete document.documentElement.dataset.density
  delete document.documentElement.dataset.fontSize
  if (origThemeAttr === null) document.documentElement.removeAttribute('data-theme')
  else document.documentElement.setAttribute('data-theme', origThemeAttr)
  if (origNotification === undefined) {
    delete (globalThis as Record<string, unknown>).Notification
  } else {
    ;(globalThis as Record<string, unknown>).Notification = origNotification
  }
  localStorage.removeItem('helmx:locale')
  localStorage.removeItem('helmx:theme')
  localStorage.removeItem('helmx:quiet-notify')
  window.matchMedia = origMatchMedia
  Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true, writable: true })
  Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true, writable: true })
  harness.cleanup()
})

describe('mobile-bottom-nav', () => {
  test('pure helpers map every ResolvedTarget, format tab counts, resolve MRU jump, and detect soft keyboard', () => {
    assert.equal(activeMobileBottomNavTab({ kind: 'conversation', conversationId: 1 }), 'conversations')
    assert.equal(activeMobileBottomNavTab({ kind: 'overview' }), null)
    assert.equal(activeMobileBottomNavTab({ kind: 'agent', profileId: 'assistant' }), 'new')
    assert.equal(activeMobileBottomNavTab({ kind: 'screen', pluginId: 'notes', screenId: 'index' }), 'apps')
    assert.equal(activeMobileBottomNavTab({ kind: 'profiles' }), 'settings')
    assert.equal(activeMobileBottomNavTab({ kind: 'plugins' }), 'settings')

    assert.deepEqual(formatMobileNavTabCount(0), { text: '0', overflow: false, empty: true })
    assert.deepEqual(formatMobileNavTabCount(-2), { text: '0', overflow: false, empty: true })
    assert.deepEqual(formatMobileNavTabCount(5), { text: '5', overflow: false, empty: false })
    assert.deepEqual(formatMobileNavTabCount(99), { text: '99', overflow: false, empty: false })
    assert.deepEqual(formatMobileNavTabCount(120), { text: '99+', overflow: true, empty: false })

    const archivedConv = makeConversation({ id: 5, title: 'Archived', updatedAt: 9999, tags: [ARCHIVED_TAG] })
    const humanConv = makeConversation({ id: 2, title: 'Recent Human', updatedAt: 500 })
    const jump = resolveMobileConversationsJumpTarget({
      workspaceTabs: {
        strip: {
          activeKey: 'overview',
          tabs: [{ key: 'overview', label: 'Tasks', icon: 'activity' }],
          mru: ['c:5', 'overview'],
        },
        targetByKey: {
          overview: { kind: 'overview' },
          'c:5': { kind: 'conversation', conversationId: 5 },
        },
        persistedLabels: {},
        conversationBaselines: {},
        suppressedAutoPinKeys: [],
        recentlyClosed: [],
      },
      conversations: [archivedConv, humanConv],
    })
    assert.deepEqual(jump, { kind: 'conversation', conversationId: 2 })

    assert.equal(isVisualViewportKeyboardOpen(844, 844 - MOBILE_KEYBOARD_SHRINK_THRESHOLD_PX - 1), true)
    assert.equal(isVisualViewportKeyboardOpen(844, 844), false)

    const textInput = document.createElement('input')
    textInput.type = 'text'
    assert.equal(isSoftKeyboardEditableElement(textInput), true)
    const fileInput = document.createElement('input')
    fileInput.type = 'file'
    assert.equal(isSoftKeyboardEditableElement(fileInput), false)
  })

  test('App on mobile viewport renders Chats / Tabs / New / Apps / Settings, deduplicates topbar [N], and restores topbar [N] when hidden', async () => {
    setMobileViewport(390, 844, true)
    await harness.mountApp(
      '#/c/1',
      () => harness.getHost()?.querySelector('[data-testid="mobile-bottom-nav"]') !== null,
      {
        profiles: [{ id: 'assistant', name: 'Assistant' }],
        conversations: [
          makeShortcutConversation(1, { title: 'Topic 1' }),
          makeShortcutConversation(2, { title: 'Topic 2', status: 'blocked', pendingAskCount: 1 }),
        ],
        plugins: [makePlugin({ id: 'notes', name: 'Notes', enabled: true, status: 'active' })],
        ui: [
          {
            pluginId: 'notes',
            surface: 'screen',
            spec: { id: 'index', label: { en: 'Notes App', 'zh-CN': '笔记应用' } },
          } as unknown as PluginUiContribution,
          {
            pluginId: 'notes',
            surface: 'sidebar.item',
            spec: { id: 'notes', label: { en: 'Notes App', 'zh-CN': '笔记应用' }, target: 'screen:notes/index' },
          } as unknown as PluginUiContribution,
        ],
      },
    )

    const host = harness.getHost()!
    const nav = host.querySelector<HTMLElement>('[data-testid="mobile-bottom-nav"]')!
    assert.ok(nav !== null)
    assert.ok(host.querySelector('.helmx-shell.has-mobile-bottom-nav') !== null)

    // Exact 5-item order: Chats / Tabs / New / Apps / Settings
    const buttons = [...nav.querySelectorAll<HTMLButtonElement>('button[data-testid]')]
    assert.deepEqual(
      buttons.map((b) => b.getAttribute('data-testid')),
      ['mobile-nav-chats', 'mobile-nav-tabs', 'mobile-nav-new', 'mobile-nav-apps', 'mobile-nav-settings'],
    )

    // Bottom bar shown -> topbar does NOT render duplicate [N] button
    assert.ok(host.querySelector('.mobile-workspace-tab-btn') === null)

    // Gesture exclusion prevents drawer/tab swipe hijacking taps inside bottom nav
    const chatsBtn = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-chats"]')!
    assert.equal(isSwipeExcludedTarget(chatsBtn, host), true)
    assert.equal(chatsBtn.getAttribute('aria-current'), 'page')

    // Tabs button reflects initial count (1) + unviewed blocked activity (#2), clears while viewing #2, and restores when returning to #1
    const tabsBtn = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-tabs"]')!
    assert.equal(tabsBtn.getAttribute('data-tab-count'), '1')
    assert.ok(tabsBtn.querySelector('.mobile-bottom-nav-dot[data-tone="blocked"]') !== null)

    window.history.replaceState(null, '', '#/c/2')
    await act(async () => window.dispatchEvent(new HashChangeEvent('hashchange')))
    await waitForCondition(() => tabsBtn.getAttribute('data-tab-count') === '2')
    await waitForCondition(() => tabsBtn.querySelector('.mobile-bottom-nav-dot') === null)

    window.history.replaceState(null, '', '#/c/1')
    await act(async () => window.dispatchEvent(new HashChangeEvent('hashchange')))
    await waitForCondition(() => tabsBtn.querySelector('.mobile-bottom-nav-dot[data-tone="blocked"]') !== null)

    // Clicking Tabs opens the same TabSwitcherDialog, Escape restores focus to Tabs button
    tabsBtn.focus()
    await actClick(tabsBtn)
    const switcher = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.ok(switcher !== null)
    assert.equal(tabsBtn.getAttribute('aria-pressed'), 'true')
    await actKey(switcher, 'Escape')
    await waitForCondition(() => host.querySelector('.mobile-workspace-tab-switcher') === null)
    await waitForCondition(() => document.activeElement === tabsBtn)

    // Overview remains accessible from the conversation drawer.
    await actClick(chatsBtn)
    await waitForCondition(() => host.querySelector('.helmx-shell.sidebar-open') !== null)
    await actClick(host.querySelector<HTMLButtonElement>('.sidebar-topic-actions button[aria-label="Conversation overview"]')!)
    await waitForCondition(() => window.location.hash === '#/overview')

    // Tap Chats -> jumps back to MRU conversation (#/c/1)
    await actClick(host.querySelector<HTMLElement>('[data-testid="mobile-nav-chats"]')!)
    await waitForCondition(() => window.location.hash === '#/c/1')

    // Tap New -> opens Agent Standby (no eager conversation creation)
    await actClick(host.querySelector<HTMLElement>('[data-testid="mobile-nav-new"]')!)
    await waitForCondition(() => window.location.hash.startsWith('#/a/assistant'))
    assert.equal(host.querySelector('[data-testid="mobile-nav-new"]')!.getAttribute('aria-current'), 'page')
    const expectedCount = tabsBtn.getAttribute('data-tab-count')!
    assert.equal(expectedCount, '4')

    // Soft keyboard hides bottom nav AND restores topbar [N] button with count & background status
    await act(async () => {
      document.documentElement.setAttribute('data-helmx-keyboard-open', 'true')
    })
    await waitForCondition(() => host.querySelector('[data-testid="mobile-bottom-nav"]') === null)
    assert.equal(host.querySelector('.helmx-shell')!.classList.contains('has-mobile-bottom-nav'), false)
    const topbarTabBtn = host.querySelector<HTMLButtonElement>('.mobile-workspace-tab-btn')!
    assert.ok(topbarTabBtn !== null)
    assert.equal(topbarTabBtn.getAttribute('data-count'), expectedCount)
    assert.ok(topbarTabBtn.querySelector('.helmx-tab-count-status[data-tone="blocked"]') !== null)

    await act(async () => {
      document.documentElement.removeAttribute('data-helmx-keyboard-open')
    })
    await waitForCondition(() => host.querySelector('[data-testid="mobile-bottom-nav"]') !== null)
    assert.ok(host.querySelector('.mobile-workspace-tab-btn') === null)
  })

  test('short landscape viewport keeps the tab switcher in the top bar', async () => {
    setMobileViewport(740, 360)
    await harness.mountApp('#/c/1', () => Boolean(harness.getHost()?.querySelector('.mobile-workspace-tab-btn')))
    const host = harness.getHost()!
    assert.ok(host.querySelector('.mobile-bottom-nav') === null)
    await actClick(host.querySelector<HTMLButtonElement>('.mobile-workspace-tab-btn')!)
    await waitForCondition(() => host.querySelector('.mobile-workspace-tab-switcher') !== null)
  })

  test('MobileBottomNav + MobileWorkspaceTabControls handle 0 tabs gracefully and switch en <-> zh-CN cleanly', async () => {
    setMobileViewport(360, 740, true)
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConversation({ id: 1, title: 'Chat 1' })],
      profiles: [{ id: 'assistant', name: 'Assistant' } as never],
    })
    ;(store as unknown as { commit(p: { workspaceTabs: WorkspaceTabsControllerState }): void }).commit({
      workspaceTabs: createEmptyWorkspaceTabsState(),
    })

    function Harness(): React.JSX.Element {
      const [switcherOpen, setSwitcherOpen] = React.useState(false)
      return (
        <HostStoreProviders value={store}>
          <TooltipProvider>
            <div className="helmx-shell has-mobile-bottom-nav">
              <main className="helmx-main-stage">
                <MobileWorkspaceTabControls
                  open={switcherOpen}
                  onOpenChange={setSwitcherOpen}
                  hideTopbarTabCount
                  inlineDialog
                >
                  <div>Body</div>
                </MobileWorkspaceTabControls>
                <MobileBottomNav
                  tabSwitcherOpen={switcherOpen}
                  onOpenTabSwitcher={() => setSwitcherOpen(true)}
                />
              </main>
            </div>
          </TooltipProvider>
        </HostStoreProviders>
      )
    }

    try {
      standaloneMount = await mountDomRoot(<Harness />)
      const host = standaloneMount.container
      const zeroTabsBtn = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-tabs"]')!
      assert.equal(zeroTabsBtn.getAttribute('data-tab-count'), '0')
      assert.equal(zeroTabsBtn.getAttribute('data-empty'), 'true')
      assert.ok(zeroTabsBtn.classList.contains('is-empty'))
      assert.ok(zeroTabsBtn.querySelector('.mobile-bottom-nav-dot') === null)

      // Clicking Tabs at 0 tabs opens the empty TabSwitcherDialog cleanly
      await actClick(zeroTabsBtn)
      const emptySwitcher = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
      assert.ok(emptySwitcher !== null)
      const modeCounts = [...emptySwitcher.querySelectorAll<HTMLElement>('.helmx-tab-switcher-modes .helmx-tab-count')].map(
        (el) => el.textContent?.trim(),
      )
      assert.deepEqual(modeCounts, ['0', '0'])
      assert.ok(emptySwitcher.textContent?.includes('No open tabs') === true)
      await actKey(emptySwitcher, 'Escape')
      await flushMacrotask(0)
      assert.ok(host.querySelector('.mobile-workspace-tab-switcher') === null)

      // Switching locale to zh-CN updates all 5 icon-only bottom nav tooltips/aria-labels & empty state immediately
      await act(async () => {
        store.setLocale('zh-CN')
        ;(store as unknown as { commit(p: { workspaceTabs: WorkspaceTabsControllerState }): void }).commit({
          workspaceTabs: createEmptyWorkspaceTabsState(),
        })
      })
      assert.equal(host.querySelectorAll('.mobile-bottom-nav-label').length, 0)
      assert.deepEqual(
        [...host.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-bottom-nav"] button[data-testid]')].map(
          (el) => el.getAttribute('title'),
        ),
        ['会话', '已打开标签页（0）', '新建', '应用', '设置'],
      )
      await actClick(zeroTabsBtn)
      const zhSwitcher = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
      assert.ok(zhSwitcher.textContent?.includes('暂无已打开标签页') === true)

      // Empty Apps menu shows "暂无可用视图" when no apps exist
      await actKey(zhSwitcher, 'Escape')
      await flushMacrotask(0)
      const appsTrigger = host.querySelector<HTMLElement>('[data-testid="mobile-nav-apps"]')!
      await act(async () => {
        appsTrigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
      })
      await waitForCondition(() => document.querySelector('.mobile-bottom-nav-menu') !== null)
      assert.ok(document.querySelector('.mobile-bottom-nav-menu')!.textContent?.includes('暂无可用视图') === true)
    } finally {
      store.dispose()
    }
  })

  test('Apps and Settings menus with active state, badges, zh-CN/en labels, focus, and gesture mutual exclusion', async () => {
    setMobileViewport(320, 640, true)
    await harness.mountApp(
      '#/c/1',
      () => harness.getHost()?.querySelector('[data-testid="mobile-bottom-nav"]') !== null,
      {
        profiles: [{ id: 'assistant', name: 'Assistant' }],
        conversations: [makeShortcutConversation(1, { title: 'Topic 1' })],
        plugins: [
          makePlugin({ id: 'notes', name: 'Notes', enabled: true, status: 'active' }),
          makePlugin({ id: 'monitor', name: 'Monitor', enabled: true, status: 'active' }),
        ],
        ui: [
          {
            pluginId: 'notes',
            surface: 'screen',
            spec: { id: 'index', label: { en: 'Notes App', 'zh-CN': '笔记应用' } },
          } as unknown as PluginUiContribution,
          {
            pluginId: 'notes',
            surface: 'sidebar.item',
            spec: {
              id: 'notes',
              label: { en: 'Notes App', 'zh-CN': '笔记应用' },
              target: 'screen:notes/index',
              badge: { doc: 'summary', countField: 'unread', toneField: 'tone' },
            },
          } as unknown as PluginUiContribution,
          {
            pluginId: 'monitor',
            surface: 'screen',
            spec: { id: 'live', label: { en: 'Live Monitor', 'zh-CN': '实时监控' } },
          } as unknown as PluginUiContribution,
          {
            pluginId: 'monitor',
            surface: 'sidebar.item',
            spec: {
              id: 'monitor',
              label: { en: 'Live Monitor', 'zh-CN': '实时监控' },
              target: 'screen:monitor/live',
              badge: { doc: 'state', dotField: 'running', toneField: 'tone' },
            },
          } as unknown as PluginUiContribution,
        ],
      },
    )

    // Deliver live plugin doc updates via SSE so screen badges & Apps dot reflect real store state
    await act(async () => {
      sendPluginDocEvent(harness.getSendEvent(), 2, 'notes', 'summary', { unread: 4, tone: 'warn' })
      sendPluginDocEvent(harness.getSendEvent(), 3, 'monitor', 'state', { running: true, tone: 'ok' })
    })

    const host = harness.getHost()!
    const appsTrigger = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-apps"]')!
    assert.ok(appsTrigger !== null)
    await waitForCondition(
      () => appsTrigger.querySelector('.mobile-bottom-nav-dot[data-tone="blocked"]') !== null,
    )

    // Open Apps menu -> swipe on shell is mutually excluded (does not open sidebar)
    await act(async () => {
      appsTrigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') !== null)
    const menuContent = host.querySelector<HTMLElement>('.mobile-bottom-nav-menu')!
    assert.equal(menuContent.getAttribute('data-swipe-ignore'), 'true')

    const stage = host.querySelector<HTMLElement>('.helmx-main-stage')!
    await act(async () => swipe(stage, [[80, 320], [110, 321], [190, 322]], 100))
    assert.equal(host.querySelector('.helmx-shell')!.classList.contains('sidebar-open'), false)

    // Verify dynamic plugin badges (count + dot)
    const menuItems = [...menuContent.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    const notesItem = menuItems.find((el) => el.textContent?.includes('Notes App'))!
    assert.ok(notesItem !== undefined)
    assert.equal(notesItem.querySelector('.mobile-bottom-nav-menu-count')?.textContent, '4')
    assert.ok(notesItem.querySelector('.helmx-status-light[data-tone="blocked"]') !== null)
    const monitorItem = menuItems.find((el) => el.textContent?.includes('Live Monitor'))!
    assert.ok(monitorItem !== undefined)
    assert.ok(monitorItem.querySelector('.helmx-status-light[data-tone="done"]') !== null)
    assert.equal(menuItems.length, 2)

    // Escape closes Apps menu and restores focus to Apps trigger
    await actKey(menuContent, 'Escape')
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') === null)
    await waitForCondition(() => document.activeElement === appsTrigger)

    // Keyboard open via Enter, select Notes App -> navigates & marks Apps + Notes checked
    await actKey(appsTrigger, 'Enter')
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') !== null)
    await actClick(
      [...host.querySelectorAll<HTMLElement>('.mobile-bottom-nav-menu [role="menuitem"]')].find((el) =>
        el.textContent?.includes('Notes App'),
      )!,
    )
    await waitForCondition(() => window.location.hash.startsWith('#/views/notes/index'))
    assert.ok(appsTrigger.classList.contains('active'))

    // Reopen Apps menu: Notes App has checked state; navigate to Models -> Models has checked state
    await act(async () => {
      appsTrigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') !== null)
    const notesChecked = [...host.querySelectorAll<HTMLElement>('.mobile-bottom-nav-menu [role="menuitem"]')].find(
      (el) => el.textContent?.includes('Notes App'),
    )!
    assert.equal(notesChecked.getAttribute('data-checked'), 'true')

    await actKey(host.querySelector<HTMLElement>('.mobile-bottom-nav-menu')!, 'Escape')
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') === null)
    const settingsTrigger = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-settings"]')!
    await actKey(settingsTrigger, 'Enter')
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') !== null)
    const settingsItems = [...host.querySelectorAll<HTMLElement>('.mobile-bottom-nav-menu [role="menuitem"]')]
    assert.ok(settingsItems.some((el) => el.textContent?.includes('Models & credentials')))
    assert.ok(settingsItems.some((el) => el.textContent?.includes('Plugin Center')))
    assert.ok(settingsItems.some((el) => el.textContent?.includes('Global search')))
    assert.ok(settingsItems.some((el) => el.textContent?.includes('Preferences')))
    assert.ok(settingsItems.some((el) => el.textContent?.includes('Focus mode')))

    const modelsItem = settingsItems.find((el) => el.textContent?.includes('Models & credentials'))!
    await actClick(modelsItem)
    await waitForCondition(() => window.location.hash.startsWith('#/settings/models'))

    // Switch locale to zh-CN via sidebar AppearanceMenuButton -> bottom bar + Settings menu render Chinese copy
    await actClick(host.querySelector<HTMLElement>('.mobile-nav-toggle')!)
    await waitForCondition(() => host.querySelector('.sidebar-appearance-toggle') !== null)
    const prefsBtn = host.querySelector<HTMLElement>('.sidebar-appearance-toggle')!
    await actClick(prefsBtn)
    await waitForCondition(() => document.querySelector('.appearance-preferences-popover') !== null)
    const zhTab = [
      ...document.querySelectorAll<HTMLElement>('.appearance-preferences-popover [role="tab"]'),
    ].find((el) => el.textContent?.trim() === '简体中文')!
    assert.ok(zhTab !== undefined)
    await act(async () => {
      zhTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
      zhTab.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }))
      zhTab.click()
    })
    await actKey(document.querySelector<HTMLElement>('.appearance-preferences-popover')!, 'Escape')
    await waitForCondition(() => document.querySelector('.appearance-preferences-popover') === null)
    await actClick(host.querySelector<HTMLElement>('.mobile-sidebar-close')!)
    await waitForCondition(() =>
      host.querySelector('[data-testid="mobile-nav-tabs"]')?.getAttribute('title')?.includes('标签页') === true,
    )
    assert.equal(host.querySelectorAll('[data-testid="mobile-bottom-nav"] .mobile-bottom-nav-label').length, 0)
    assert.deepEqual(
      [...host.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-bottom-nav"] button[data-testid]')].map((el) =>
        el.getAttribute('aria-label'),
      ),
      ['会话列表', host.querySelector('[data-testid="mobile-nav-tabs"]')?.getAttribute('aria-label'), '新建话题', '应用与视图', '设置与工具'],
    )

    await act(async () => {
      settingsTrigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') !== null)
    const zhMenu = host.querySelector<HTMLElement>('.mobile-bottom-nav-menu')!
    assert.ok(zhMenu.textContent?.includes('系统设置'))
    assert.ok(zhMenu.textContent?.includes('工具'))
    const zhModels = [...zhMenu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes('模型'),
    )!
    assert.equal(zhModels.getAttribute('data-checked'), 'true')

    // Global search tool keeps focus in palette modal (not stolen by Settings trigger)
    const zhPalette = [...zhMenu.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes('全局搜索'),
    )!
    await actClick(zhPalette)
    await waitForCondition(() => document.querySelector('.palette-modal') !== null)
    await flushMacrotask(0)
    const paletteInput = document.querySelector<HTMLElement>('.palette-modal input')
    assert.ok(paletteInput !== null && document.activeElement === paletteInput)
    await actKey(document.querySelector<HTMLElement>('.palette-modal')!, 'Escape')
    await waitForCondition(() => document.querySelector('.palette-modal') === null)

    // Preferences tool opens anchored preferences popover and returns focus to Settings trigger on Escape
    await act(async () => {
      settingsTrigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') !== null)
    const zhPrefsItem = [...host.querySelectorAll<HTMLElement>('.mobile-bottom-nav-menu [role="menuitem"]')].find((el) =>
      el.textContent?.includes('偏好设置'),
    )!
    assert.ok(zhPrefsItem !== undefined)
    await actClick(zhPrefsItem)
    await waitForCondition(() => host.querySelector('.appearance-preferences-popover') !== null)
    const mobilePrefsPopover = host.querySelector<HTMLElement>('.appearance-preferences-popover')!
    await actKey(mobilePrefsPopover, 'Escape')
    await waitForCondition(() => host.querySelector('.appearance-preferences-popover') === null)
    await waitForCondition(() => document.activeElement === settingsTrigger)

    // Focus mode tool hides bottom nav & restores topbar [N] alongside exit button
    await act(async () => {
      settingsTrigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') !== null)
    await actClick(
      [...host.querySelectorAll<HTMLElement>('.mobile-bottom-nav-menu [role="menuitem"]')].find((el) =>
        el.textContent?.includes('专注模式'),
      )!,
    )
    await waitForCondition(() => host.querySelector('.helmx-shell.is-focus-mode') !== null)
    await flushMacrotask(0)
    assert.ok(host.querySelector('[data-testid="mobile-bottom-nav"]') === null)
    assert.ok(host.querySelector('.mobile-nav-toggle') === null)
    assert.ok(host.querySelector('[data-testid="focus-mode-exit-btn"]') !== null)
    assert.ok(host.querySelector('.mobile-workspace-tab-btn') !== null)
  })

  test('mobile Preferences popover anchors to Settings target inside portalContainer, updates all 5 controls, preserves locale/notify on reset, and returns focus', async () => {
    setMobileViewport(320, 640, true)
    class FakeNotification {
      static permission: NotificationPermission = 'granted'
      static requestPermission = async (): Promise<NotificationPermission> => 'granted'
    }
    ;(globalThis as Record<string, unknown>).Notification = FakeNotification

    const store = makeTestStore({
      locale: 'en',
      localePreference: 'en',
      themePreference: 'system',
      quietNotifyEnabled: false,
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConversation({ id: 1, title: 'Chat 1' })],
      profiles: [{ id: 'assistant', name: 'Assistant' } as never],
    })

    function MobilePrefsHarness(): React.JSX.Element {
      const [prefsOpen, setPrefsOpen] = React.useState(false)
      const [shellEl, setShellEl] = React.useState<HTMLDivElement | null>(null)
      const settingsBtnRef = React.useRef<HTMLButtonElement | null>(null)
      return (
        <HostStoreProviders value={store}>
          <TooltipProvider>
            <AppearancePreferencesSync />
            <div ref={setShellEl} className="helmx-shell has-mobile-bottom-nav">
              <main className="helmx-main-stage">
                <nav className="mobile-bottom-nav">
                  <button
                    ref={settingsBtnRef}
                    type="button"
                    data-testid="mobile-nav-settings-anchor"
                    onClick={() => setPrefsOpen(true)}
                  >
                    Settings
                  </button>
                </nav>
                <AppearanceMenuButton
                  open={prefsOpen}
                  onOpenChange={setPrefsOpen}
                  anchorRef={settingsBtnRef}
                  returnFocusRef={settingsBtnRef}
                  hideTrigger
                  menuSide="top"
                  menuAlign="end"
                  sideOffset={8}
                  portalContainer={shellEl}
                />
              </main>
            </div>
          </TooltipProvider>
        </HostStoreProviders>
      )
    }

    try {
      standaloneMount = await mountDomRoot(<MobilePrefsHarness />)
      const shell = standaloneMount.container.querySelector<HTMLElement>('.helmx-shell')!
      const anchorBtn = shell.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-settings-anchor"]')!
      anchorBtn.focus()
      await actClick(anchorBtn)
      await waitForCondition(() => shell.querySelector('.appearance-preferences-popover') !== null)

      const popover = shell.querySelector<HTMLElement>('.appearance-preferences-popover')!
      assert.equal(popover.getAttribute('data-swipe-ignore'), 'true')

      const clickTab = async (label: string): Promise<void> => {
        const tab = [...popover.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
          (el) => el.textContent?.trim() === label,
        )!
        assert.ok(tab !== undefined, `Expected tab ${label}`)
        await act(async () => {
          tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
          tab.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }))
          tab.click()
        })
      }

      await clickTab('Dark')
      await clickTab('Compact')
      await clickTab('Large')
      await clickTab('简体中文')
      await actClick(popover.querySelector<HTMLButtonElement>('[role="switch"]')!)
      await waitForCondition(() => store.getPrefsSlice().quietNotifyEnabled === true)

      assert.equal(store.getPrefsSlice().themePreference, 'dark')
      assert.equal(document.documentElement.dataset.density, 'compact')
      assert.equal(document.documentElement.dataset.fontSize, 'lg')
      assert.equal(store.getPrefsSlice().localePreference, 'zh-CN')

      const resetBtn = popover.querySelector<HTMLButtonElement>('[data-appearance-reset="true"]')!
      assert.ok(resetBtn !== null)
      await actClick(resetBtn)
      await waitForCondition(() => store.getPrefsSlice().themePreference === 'system')
      assert.equal(document.documentElement.dataset.density, 'standard')
      assert.equal(document.documentElement.dataset.fontSize, 'md')
      assert.equal(store.getPrefsSlice().localePreference, 'zh-CN')
      assert.equal(store.getPrefsSlice().quietNotifyEnabled, true)

      await actKey(popover, 'Escape')
      await waitForCondition(() => shell.querySelector('.appearance-preferences-popover') === null)
      await waitForCondition(() => document.activeElement === anchorBtn)
    } finally {
      store.dispose()
    }
  })

  test('ScreenSpec.activity unread done status lights Apps button, expanded Apps menu item, and sidebar rail entry consistently', async () => {
    setMobileViewport(390, 844, true)
    await harness.mountApp(
      '#/c/1',
      () => harness.getHost()?.querySelector('[data-testid="mobile-bottom-nav"]') !== null,
      {
        profiles: [{ id: 'assistant', name: 'Assistant' }],
        conversations: [makeShortcutConversation(1, { title: 'Topic 1' })],
        plugins: [
          makePlugin({ id: 'builtin:workflow', name: 'Workflow', enabled: true, status: 'active' }),
        ],
        ui: [
          {
            pluginId: 'builtin:workflow',
            surface: 'screen',
            spec: {
              id: 'library',
              label: { en: 'Workflow Library', 'zh-CN': '工作流库' },
              icon: 'workflow',
              activity: {
                doc: 'runs-signal',
                itemsField: 'activityItems',
                itemParam: 'run',
                defaultParams: { tab: 'runs' },
                quietNotify: false,
              },
            },
          } as unknown as PluginUiContribution,
          {
            pluginId: 'builtin:workflow',
            surface: 'sidebar.item',
            spec: {
              id: 'workflow-library',
              label: { en: 'Workflow Library', 'zh-CN': '工作流库' },
              icon: 'workflow',
              target: 'screen:builtin:workflow/library',
              order: 21,
              quickEntry: true,
              badge: {
                doc: 'runs-signal',
                countField: 'standaloneRunningCount',
                toneField: 'tone',
              },
            },
          } as unknown as PluginUiContribution,
        ],
      },
    )

    // Standalone workflow finished (unread done): standaloneRunningCount is 0 and tone is neutral,
    // while activityItems carries the unread completed run.
    await act(async () => {
      sendPluginDocEvent(harness.getSendEvent(), 2, 'builtin:workflow', 'runs-signal', {
        rev: 2,
        runningCount: 0,
        standaloneRunningCount: 0,
        tone: 'neutral',
        activityItems: [
          {
            id: 'run-done-1',
            title: 'Deploy',
            statusTone: 'done',
            statusLabel: { en: 'Completed', 'zh-CN': '已完成' },
          },
        ],
        updatedAt: Date.now(),
      })
    })

    const host = harness.getHost()!
    const appsTrigger = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-apps"]')!
    await waitForCondition(
      () => appsTrigger.querySelector('.mobile-bottom-nav-dot[data-tone="done"]') !== null,
    )

    // Expand Apps menu -> Workflow Library item must show the matching green done dot
    await act(async () => {
      appsTrigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') !== null)
    const wfMenuItem = [
      ...host.querySelectorAll<HTMLElement>('.mobile-bottom-nav-menu [role="menuitem"]'),
    ].find((el) => el.textContent?.includes('Workflow Library'))!
    assert.ok(wfMenuItem !== undefined)
    assert.ok(wfMenuItem.querySelector('.helmx-status-light[data-tone="done"]') !== null)

    // Close Apps menu, open sidebar drawer -> Workflow Library rail icon must also show the green done dot
    await actKey(host.querySelector<HTMLElement>('.mobile-bottom-nav-menu')!, 'Escape')
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') === null)
    await actClick(host.querySelector<HTMLElement>('.mobile-nav-toggle')!)
    await waitForCondition(() => host.querySelector('.helmx-shell.sidebar-open') !== null)
    const wfRailBtn = [
      ...host.querySelectorAll<HTMLButtonElement>('.activity-rail .rail-quick-btn'),
    ].find((el) => el.getAttribute('aria-label')?.includes('Workflow Library'))!
    assert.ok(wfRailBtn !== undefined)
    assert.ok(wfRailBtn.querySelector('.rail-quick-dot[data-tone="done"]') !== null)
  })
})
