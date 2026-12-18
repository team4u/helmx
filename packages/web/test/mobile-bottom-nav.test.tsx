import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { PluginUiContribution } from '@helmx/protocol'
import { TooltipProvider, UiStateStore } from '@helmx/ui'
import { recordLastCreatedProfile } from '../src/profiles/last-created-profile.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import {
  MOBILE_KEYBOARD_SHRINK_THRESHOLD_PX, activeMobileBottomNavTab, formatMobileNavTabCount,
  isSoftKeyboardEditableElement, isVisualViewportKeyboardOpen, resolveMobileConversationsJumpTarget,
} from '../src/shell/mobile-bottom-nav-model.js'
import { getStandbyDraft, standbyDraftKey, updateStandbyDraft } from '../src/conversation/conversation-stores.js'
import { isSwipeExcludedTarget } from '../src/shell/mobile-drawer-gesture.js'
import { createEmptyWorkspaceTabsState, type WorkspaceTabsControllerState } from '../src/shell/workspace-tabs-model.js'
import { actClick, actKey, flushMacrotask, mountDomRoot, waitForCondition, type MountedDomRoot } from './helpers/dom-harness.js'
import { navHash } from './helpers/right-stage-nav-harness.js'
import { typeComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { createShortcutsAppHarness, makeShortcutConversation } from './helpers/shortcuts-harness.js'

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
    const maxW = /\(max-width:\s*(\d+)px\)/.exec(query)
    if (maxW !== null) matches = width <= Number(maxW[1])
    const maxH = /\(max-height:\s*(\d+)px\)/.exec(query)
    if (maxH !== null) matches = height <= Number(maxH[1])
    const minW = /\(min-width:\s*(\d+)px\)/.exec(query)
    if (minW !== null) matches = width >= Number(minW[1])
    if (query.includes('pointer: coarse')) matches = coarse
    return { matches, media: query, onchange: null, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false } as unknown as MediaQueryList
  }) as typeof window.matchMedia
}

function swipe(target: EventTarget, points: Array<[number, number]>, startMs = 100): void {
  const mkTouch = (x: number, y: number) => ({ identifier: 1, clientX: x, clientY: y, target }) as unknown as Touch
  target.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [mkTouch(points[0]![0], points[0]![1])] }))
  for (let i = 1; i < points.length; i += 1) {
    const ev = new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [mkTouch(points[i]![0], points[i]![1])] })
    Object.defineProperty(ev, 'timeStamp', { value: startMs + i * 20 })
    target.dispatchEvent(ev)
  }
  const last = points[points.length - 1]!
  const endEv = new TouchEvent('touchend', { bubbles: true, cancelable: true, changedTouches: [mkTouch(last[0], last[1])] })
  Object.defineProperty(endEv, 'timeStamp', { value: startMs + points.length * 20 })
  target.dispatchEvent(endEv)
}

const sendPluginDocEvent = (send: ((c: Uint8Array) => void) | undefined, seq: number, pluginId: string, name: string, value: unknown): void => {
  send?.(encoder.encode(`event: plugin.doc.updated\ndata: ${JSON.stringify({ seq, event: { type: 'plugin.doc.updated', doc: { pluginId, name, value } } })}\n\n`))
}

const pointerDown = (el: HTMLElement) =>
  act(async () => { el.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })

const openNavMenu = async (trigger: HTMLElement, root: ParentNode = document): Promise<HTMLElement> => {
  await pointerDown(trigger)
  await waitForCondition(() => root.querySelector('.mobile-bottom-nav-menu') !== null)
  return root.querySelector<HTMLElement>('.mobile-bottom-nav-menu')!
}

const menuItemByText = (root: ParentNode, text: string): HTMLElement =>
  [...root.querySelectorAll<HTMLElement>('.mobile-bottom-nav-menu [role="menuitem"]')].find((el) => el.textContent?.includes(text))!

const clickTabLabel = async (root: ParentNode, label: string): Promise<void> => {
  const tab = [...root.querySelectorAll<HTMLElement>('[role="tab"]')].find((el) => el.textContent?.trim() === label)!
  assert.ok(tab !== undefined, `Expected tab ${label}`)
  await act(async () => {
    tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
    tab.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }))
    tab.click()
  })
}

const screenNavPair = (pluginId: string, id: string, navId: string, label: { en: string; 'zh-CN': string }, screenExtra?: Record<string, unknown>, navExtra?: Record<string, unknown>): PluginUiContribution[] => [
  { pluginId, surface: 'screen', spec: { id, label, ...screenExtra } } as unknown as PluginUiContribution,
  { pluginId, surface: 'sidebar.item', spec: { id: navId, label, target: `screen:${pluginId}/${id}`, ...navExtra } } as unknown as PluginUiContribution,
]

let standaloneMount: MountedDomRoot | undefined

afterEach(async () => {
  if (standaloneMount) { await standaloneMount.unmount(); standaloneMount = undefined }
  document.documentElement.removeAttribute('data-helmx-keyboard-open')
  delete document.documentElement.dataset.density
  delete document.documentElement.dataset.fontSize
  if (origThemeAttr === null) document.documentElement.removeAttribute('data-theme')
  else document.documentElement.setAttribute('data-theme', origThemeAttr)
  if (origNotification === undefined) delete (globalThis as Record<string, unknown>).Notification
  else (globalThis as Record<string, unknown>).Notification = origNotification
  for (const k of ['helmx:locale', 'helmx:theme', 'helmx:quiet-notify']) localStorage.removeItem(k)
  window.matchMedia = origMatchMedia
  Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true, writable: true })
  Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true, writable: true })
  harness.cleanup()
})

describe('mobile-bottom-nav', () => {
  test('pure helpers map every ResolvedTarget, format tab counts, resolve MRU jump, and detect soft keyboard', () => {
    for (const [target, expected] of [
      [{ kind: 'conversation', conversationId: 1 }, 'conversations'],
      [{ kind: 'overview' }, null],
      [{ kind: 'agent', profileId: 'assistant' }, 'new'],
      [{ kind: 'screen', pluginId: 'notes', screenId: 'index' }, 'apps'],
      [{ kind: 'profiles' }, 'settings'],
      [{ kind: 'plugins' }, 'settings'],
    ] as const) {
      assert.equal(activeMobileBottomNavTab(target), expected)
    }
    for (const [n, expected] of [
      [0, { text: '0', overflow: false, empty: true }],
      [-2, { text: '0', overflow: false, empty: true }],
      [5, { text: '5', overflow: false, empty: false }],
      [99, { text: '99', overflow: false, empty: false }],
      [120, { text: '99+', overflow: true, empty: false }],
    ] as const) {
      assert.deepEqual(formatMobileNavTabCount(n), expected)
    }

    const jump = resolveMobileConversationsJumpTarget({
      workspaceTabs: {
        strip: { activeKey: 'overview', tabs: [{ key: 'overview', label: 'Tasks', icon: 'activity' }], mru: ['c:5', 'overview'] },
        targetByKey: { overview: { kind: 'overview' }, 'c:5': { kind: 'conversation', conversationId: 5 } },
        persistedLabels: {}, conversationBaselines: {}, suppressedAutoPinKeys: [], recentlyClosed: [],
      },
      conversations: [
        makeConversation({ id: 5, title: 'Archived', updatedAt: 9999, tags: [ARCHIVED_TAG] }),
        makeConversation({ id: 2, title: 'Recent Human', updatedAt: 500 }),
      ],
    })
    assert.deepEqual(jump, { kind: 'conversation', conversationId: 2 })
    assert.equal(isVisualViewportKeyboardOpen(844, 844 - MOBILE_KEYBOARD_SHRINK_THRESHOLD_PX - 1), true)
    assert.equal(isVisualViewportKeyboardOpen(844, 844), false)

    const textInput = Object.assign(document.createElement('input'), { type: 'text' })
    const fileInput = Object.assign(document.createElement('input'), { type: 'file' })
    assert.equal(isSoftKeyboardEditableElement(textInput), true)
    assert.equal(isSoftKeyboardEditableElement(fileInput), false)
  })

  test('App on mobile viewport renders Chats / Tabs / New / Apps / Settings, deduplicates topbar [N], and restores topbar [N] when hidden', async () => {
    setMobileViewport(390, 844, true)
    await harness.mountApp('#/c/1', () => harness.getHost()?.querySelector('[data-testid="mobile-bottom-nav"]') !== null, {
      profiles: [{ id: 'assistant', name: 'Assistant' }],
      conversations: [
        makeShortcutConversation(1, { title: 'Topic 1' }),
        makeShortcutConversation(2, { title: 'Topic 2', status: 'blocked', pendingAskCount: 1 }),
      ],
      plugins: [makePlugin({ id: 'notes', name: 'Notes', enabled: true, status: 'active' })],
      ui: screenNavPair('notes', 'index', 'notes', { en: 'Notes App', 'zh-CN': '笔记应用' }),
    })

    const host = harness.getHost()!
    const nav = host.querySelector<HTMLElement>('[data-testid="mobile-bottom-nav"]')!
    assert.ok(nav !== null && host.querySelector('.helmx-shell.has-mobile-bottom-nav') !== null && host.querySelector('.mobile-workspace-tab-btn') === null)
    assert.deepEqual([...nav.querySelectorAll<HTMLButtonElement>('button[data-testid]')].map((b) => b.getAttribute('data-testid')),
      ['mobile-nav-chats', 'mobile-nav-tabs', 'mobile-nav-new', 'mobile-nav-apps', 'mobile-nav-settings'])

    const chatsBtn = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-chats"]')!
    assert.ok(isSwipeExcludedTarget(chatsBtn, host) && chatsBtn.getAttribute('aria-current') === 'page')

    const tabsBtn = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-tabs"]')!
    assert.ok(tabsBtn.getAttribute('data-tab-count') === '1' && tabsBtn.querySelector('.mobile-bottom-nav-dot[data-tone="blocked"]') !== null)

    window.history.replaceState(null, '', '#/c/2')
    await act(async () => window.dispatchEvent(new HashChangeEvent('hashchange')))
    await waitForCondition(() => tabsBtn.getAttribute('data-tab-count') === '2' && tabsBtn.querySelector('.mobile-bottom-nav-dot') === null)

    window.history.replaceState(null, '', '#/c/1')
    await act(async () => window.dispatchEvent(new HashChangeEvent('hashchange')))
    await waitForCondition(() => tabsBtn.querySelector('.mobile-bottom-nav-dot[data-tone="blocked"]') !== null)

    tabsBtn.focus()
    await actClick(tabsBtn)
    const switcher = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.ok(switcher !== null && tabsBtn.getAttribute('aria-pressed') === 'true')
    await actKey(switcher, 'Escape')
    await waitForCondition(() => host.querySelector('.mobile-workspace-tab-switcher') === null && document.activeElement === tabsBtn)

    await actClick(chatsBtn)
    await waitForCondition(() => host.querySelector('.helmx-shell.sidebar-open') !== null)
    await actClick(host.querySelector<HTMLButtonElement>('.sidebar-topic-actions button[aria-label="Conversation overview"]')!)
    await waitForCondition(() => window.location.hash === '#/overview')

    await actClick(host.querySelector<HTMLElement>('[data-testid="mobile-nav-chats"]')!)
    await waitForCondition(() => window.location.hash === '#/c/1')

    await actClick(host.querySelector<HTMLElement>('[data-testid="mobile-nav-new"]')!)
    await waitForCondition(() => window.location.hash.startsWith('#/a/assistant'))
    assert.equal(host.querySelector('[data-testid="mobile-nav-new"]')!.getAttribute('aria-current'), 'page')
    assert.equal(tabsBtn.getAttribute('data-tab-count'), '4')

    await act(async () => { document.documentElement.setAttribute('data-helmx-keyboard-open', 'true') })
    await waitForCondition(() => host.querySelector('[data-testid="mobile-bottom-nav"]') === null)
    assert.equal(host.querySelector('.helmx-shell')!.classList.contains('has-mobile-bottom-nav'), false)
    const topbarTabBtn = host.querySelector<HTMLButtonElement>('.mobile-workspace-tab-btn')!
    assert.ok(topbarTabBtn !== null && topbarTabBtn.getAttribute('data-count') === '4' && topbarTabBtn.querySelector('.helmx-tab-count-status[data-tone="blocked"]') !== null)

    await act(async () => { document.documentElement.removeAttribute('data-helmx-keyboard-open') })
    await waitForCondition(() => host.querySelector('[data-testid="mobile-bottom-nav"]') !== null)
    assert.ok(host.querySelector('.mobile-workspace-tab-btn') === null)
  })

  test('New offers plugin creation from a chat, preserves its draft, and returns to one tap when the plugin is disabled', async () => {
    setMobileViewport()
    const notes = makePlugin({ id: 'notes', name: 'Notes', enabled: true, status: 'active' })
    await harness.mountApp('#/c/1', () => !!harness.getHost()?.querySelector('[data-testid="mobile-nav-new"][aria-haspopup="dialog"]'), {
      profiles: [{ id: 'assistant', name: 'Assistant' }],
      conversations: [makeShortcutConversation(1)],
      plugins: [notes],
      ui: [
        ...screenNavPair('notes', 'index', 'notes', { en: 'Notes', 'zh-CN': '笔记' }),
        { pluginId: 'notes', surface: 'commandPalette', spec: { id: 'create-note', title: 'New note', create: true, createLabel: 'Note', target: 'screen:notes/index?create=1' } },
        { pluginId: 'notes', surface: 'commandPalette', spec: { id: 'new-note', title: 'New note in this folder', target: 'command:new-note' } },
      ],
    })
    const host = harness.getHost()!
    const newTrigger = () => host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-new"]')!
    const sheet = () => host.querySelector<HTMLElement>('.helmx-mobile-sheet[role="dialog"]:has(.helmx-mobile-action-sheet-items)')
    const actions = () => [...(sheet()?.querySelectorAll<HTMLButtonElement>('button.helmx-mobile-action-sheet-item') ?? [])]
    const openSheet = async () => {
      await actClick(newTrigger())
      await waitForCondition(() => sheet() !== null)
    }
    const draft = 'Unsent conversation draft'
    await typeComposerText(await waitForComposerEditor(host), draft)
    await act(async () => newTrigger().focus())
    await openSheet()
    assert.deepEqual(actions().map((item) => [item.textContent, item.getAttribute('aria-label')]), [['Conversation', 'New conversation'], ['Note', 'New note']])
    assert.equal(window.location.hash, '#/c/1')
    await actKey(sheet()!, 'Escape')
    await waitForCondition(() => sheet() === null && document.activeElement === newTrigger())

    await openSheet()
    const backdrop = host.querySelector<HTMLElement>('.helmx-mobile-sheet-backdrop')!
    await flushMacrotask()
    await pointerDown(backdrop)
    await actClick(backdrop)
    await waitForCondition(() => sheet() === null && document.activeElement === newTrigger())

    await openSheet()
    await actClick(sheet()!.querySelector('button[aria-label="Close"]'))
    await waitForCondition(() => sheet() === null && document.activeElement === newTrigger())
    assert.equal(window.location.hash, '#/c/1')

    await openSheet()
    await actClick(actions()[1]!)
    await waitForCondition(() => window.location.hash === '#/views/notes/index?sp.create=1' && sheet() === null)
    await actClick(host.querySelector<HTMLElement>('[data-testid="mobile-nav-chats"]')!)
    await waitForCondition(() => window.location.hash === '#/c/1')
    assert.equal((await waitForComposerEditor(host)).value, draft)

    await openSheet()
    await actClick(actions()[0]!)
    await waitForCondition(() => window.location.hash === '#/a/assistant')
    const standby = await waitForComposerEditor(host, '.agent-standby-pane textarea.composer-textarea')
    await waitForCondition(() => document.activeElement === standby && sheet() === null)

    await openSheet()
    let seq = 2
    for (const count of [4, 5, 9, 10]) {
      const commands = Array.from({ length: count - 1 }, (_, index) => ({
        pluginId: 'notes', surface: 'commandPalette',
        spec: { id: `create-${index}`, title: `Create ${index}`, create: true, target: `screen:notes/index?create=${index}` },
      }))
      const event = { type: 'plugin.changed', plugin: notes, ui: [...screenNavPair('notes', 'index', 'notes', { en: 'Notes', 'zh-CN': '笔记' }), ...commands] }
      await act(async () => {
        harness.getSendEvent()!(encoder.encode(`event: plugin.changed\ndata: ${JSON.stringify({ seq: seq++, event })}\n\n`))
      })
      await waitForCondition(() => actions().length === count)
      assert.equal(actions()[0]?.textContent, 'Conversation')
      assert.equal(actions()[1]?.textContent, 'Create 0')
    }
    await act(async () => {
      const event = { type: 'plugin.changed', plugin: { ...notes, enabled: false, status: 'disabled' }, ui: [] }
      harness.getSendEvent()!(encoder.encode(`event: plugin.changed\ndata: ${JSON.stringify({ seq, event })}\n\n`))
    })
    await waitForCondition(() => sheet() === null && !newTrigger().hasAttribute('aria-haspopup'))
    await actClick(host.querySelector<HTMLElement>('[data-testid="mobile-nav-chats"]')!)
    await waitForCondition(() => window.location.hash === '#/c/1')
    await actClick(newTrigger())
    await waitForCondition(() => window.location.hash === '#/a/assistant')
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
      localePreference: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConversation({ id: 1, title: 'Chat 1' })],
      profiles: [{ id: 'assistant', name: 'Assistant' } as never],
    })
    const clearTabs = () => (store as unknown as { commit(p: { workspaceTabs: WorkspaceTabsControllerState }): void }).commit({ workspaceTabs: createEmptyWorkspaceTabsState() })
    clearTabs()

    function Harness(): React.JSX.Element {
      const [switcherOpen, setSwitcherOpen] = React.useState(false)
      return (
        <HostStoreProviders value={store}><TooltipProvider>
          <div className="helmx-shell has-mobile-bottom-nav"><main className="helmx-main-stage">
            <MobileWorkspaceTabControls open={switcherOpen} onOpenChange={setSwitcherOpen} hideTopbarTabCount inlineDialog><div>Body</div></MobileWorkspaceTabControls>
            <MobileBottomNav tabSwitcherOpen={switcherOpen} onOpenTabSwitcher={() => setSwitcherOpen(true)} />
          </main></div>
        </TooltipProvider></HostStoreProviders>
      )
    }

    try {
      standaloneMount = await mountDomRoot(<Harness />)
      const host = standaloneMount.container
      const zeroTabsBtn = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-tabs"]')!
      assert.ok(zeroTabsBtn.getAttribute('data-tab-count') === '0' && zeroTabsBtn.getAttribute('data-empty') === 'true' && zeroTabsBtn.classList.contains('is-empty') && zeroTabsBtn.querySelector('.mobile-bottom-nav-dot') === null)

      await actClick(zeroTabsBtn)
      const emptySwitcher = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
      assert.ok(emptySwitcher.querySelector('.helmx-tab-switcher-count')?.textContent?.trim() === '0' && emptySwitcher.querySelector('.helmx-tab-switcher-leading [data-testid="workspace-activity-trigger"]') !== null && emptySwitcher.querySelector('.helmx-tab-switcher-title') !== null)
      assert.ok(emptySwitcher.textContent?.includes('No open tabs') === true)
      await actKey(emptySwitcher, 'Escape')
      await flushMacrotask(0)
      assert.ok(host.querySelector('.mobile-workspace-tab-switcher') === null)

      await act(async () => { store.setLocale('zh-CN'); clearTabs() })
      assert.equal(host.querySelectorAll('.mobile-bottom-nav-label').length, 0)
      assert.deepEqual([...host.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-bottom-nav"] button[data-testid]')].map((el) => el.getAttribute('title')),
        ['会话', '已打开标签页（0）', '新建', '应用', '设置'])
      await actClick(zeroTabsBtn)
      const zhSwitcher = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
      assert.ok(zhSwitcher.querySelector('.helmx-tab-switcher-title')?.textContent === '已打开标签页' && zhSwitcher.textContent?.includes('暂无已打开标签页') === true)

      await actKey(zhSwitcher, 'Escape')
      await flushMacrotask(0)
      const appsMenu = await openNavMenu(host.querySelector<HTMLElement>('[data-testid="mobile-nav-apps"]')!)
      assert.ok(appsMenu.textContent?.includes('暂无可用视图') === true)
    } finally { store.dispose() }
  })

  test('Apps and Settings menus with active state, badges, zh-CN/en labels, focus, and gesture mutual exclusion', async () => {
    setMobileViewport(320, 640, true)
    await harness.mountApp('#/c/1', () => harness.getHost()?.querySelector('[data-testid="mobile-bottom-nav"]') !== null, {
      profiles: [{ id: 'assistant', name: 'Assistant' }],
      conversations: [makeShortcutConversation(1, { title: 'Topic 1' })],
      plugins: [
        makePlugin({ id: 'notes', name: 'Notes', enabled: true, status: 'active' }),
        makePlugin({ id: 'monitor', name: 'Monitor', enabled: true, status: 'active' }),
      ],
      ui: [
        ...screenNavPair('notes', 'index', 'notes', { en: 'Notes App', 'zh-CN': '笔记应用' }, undefined, { badge: { doc: 'summary', countField: 'unread', toneField: 'tone' } }),
        ...screenNavPair('monitor', 'live', 'monitor', { en: 'Live Monitor', 'zh-CN': '实时监控' }, undefined, { badge: { doc: 'state', dotField: 'running', toneField: 'tone' } }),
      ],
    })

    await act(async () => {
      sendPluginDocEvent(harness.getSendEvent(), 2, 'notes', 'summary', { unread: 4, tone: 'warn' })
      sendPluginDocEvent(harness.getSendEvent(), 3, 'monitor', 'state', { running: true, tone: 'ok' })
    })

    const host = harness.getHost()!
    const appsTrigger = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-apps"]')!
    await waitForCondition(() => appsTrigger.querySelector('.mobile-bottom-nav-dot[data-tone="blocked"]') !== null)

    const menuContent = await openNavMenu(appsTrigger, host)
    assert.equal(menuContent.getAttribute('data-swipe-ignore'), 'true')
    await act(async () => swipe(host.querySelector<HTMLElement>('.helmx-main-stage')!, [[80, 320], [110, 321], [190, 322]], 100))
    assert.equal(host.querySelector('.helmx-shell')!.classList.contains('sidebar-open'), false)

    const menuItems = [...menuContent.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    const notesItem = menuItemByText(host, 'Notes App')
    const monitorItem = menuItemByText(host, 'Live Monitor')
    assert.ok(menuItems.length === 2 && notesItem.querySelector('.mobile-bottom-nav-menu-count')?.textContent === '4')
    assert.ok(notesItem.querySelector('.helmx-status-light[data-tone="blocked"]') !== null && monitorItem.querySelector('.helmx-status-light[data-tone="done"]') !== null)

    await actKey(menuContent, 'Escape')
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') === null && document.activeElement === appsTrigger)

    await actKey(appsTrigger, 'Enter')
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') !== null)
    await actClick(menuItemByText(host, 'Notes App'))
    await waitForCondition(() => window.location.hash.startsWith('#/views/notes/index'))
    assert.ok(appsTrigger.classList.contains('active'))

    await openNavMenu(appsTrigger, host)
    assert.equal(menuItemByText(host, 'Notes App').getAttribute('data-checked'), 'true')
    await actKey(host.querySelector<HTMLElement>('.mobile-bottom-nav-menu')!, 'Escape')
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') === null)

    const settingsTrigger = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-settings"]')!
    await actKey(settingsTrigger, 'Enter')
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') !== null)
    for (const label of ['Models & credentials', 'Plugin Center', 'Global search', 'Preferences', 'Focus mode', 'All shortcuts']) {
      assert.ok(menuItemByText(host, label) !== undefined, label)
    }
    await actClick(menuItemByText(host, 'Models & credentials'))
    await waitForCondition(() => window.location.hash.startsWith('#/settings/models'))

    // 「全部快捷键」收进设置菜单：底栏可见时抽屉轨道不再带工具菜单，快捷键总览仍一键可达。
    await openNavMenu(settingsTrigger, host)
    await actClick(menuItemByText(host, 'All shortcuts'))
    await waitForCondition(() => document.querySelector('.shortcuts-modal') !== null && host.querySelector('.mobile-bottom-nav-menu') === null)
    await actKey(document.querySelector<HTMLElement>('.shortcuts-modal')!, 'Escape')
    await waitForCondition(() => document.querySelector('.shortcuts-modal') === null)
    // 菜单项已卸载，对话框关闭后焦点仍回到仍在挂载的「设置」触发器。
    assert.ok(document.activeElement === settingsTrigger)

    // 底栏可见时抽屉轨道不重复底栏：偏好 / 搜索 / 设置空间由「设置」菜单承担，抽屉里不再有第二个偏好按钮。
    await openNavMenu(settingsTrigger, host)
    await actClick(menuItemByText(host, 'Preferences'))
    await waitForCondition(() => host.querySelector('.appearance-preferences-popover') !== null)
    await clickTabLabel(host.querySelector<HTMLElement>('.appearance-preferences-popover')!, '简体中文')
    await actKey(host.querySelector<HTMLElement>('.appearance-preferences-popover')!, 'Escape')
    await waitForCondition(() => host.querySelector('.appearance-preferences-popover') === null && document.activeElement === settingsTrigger)

    await actClick(host.querySelector<HTMLElement>('.mobile-nav-toggle')!)
    await waitForCondition(() => host.querySelector('.helmx-shell.sidebar-open') !== null)
    const compactDrawer = host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    assert.ok(compactDrawer.querySelector('.rail-search-btn') === null && compactDrawer.querySelector('.activity-rail-footer') === null && compactDrawer.querySelector('.rail-more-toggle') === null && compactDrawer.querySelector('.sidebar-appearance-toggle') === null)
    assert.ok(compactDrawer.querySelector('button[aria-label="Conversations space"]') === null && compactDrawer.querySelector('button[aria-label="Settings space"]') === null)
    await actClick(compactDrawer.querySelector<HTMLElement>('.mobile-sidebar-close')!)
    await waitForCondition(() => host.querySelector('.helmx-shell.sidebar-open') === null && host.querySelector('[data-testid="mobile-nav-tabs"]')?.getAttribute('title')?.includes('标签页') === true)
    assert.equal(host.querySelectorAll('[data-testid="mobile-bottom-nav"] .mobile-bottom-nav-label').length, 0)
    assert.deepEqual(
      [...host.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-bottom-nav"] button[data-testid]')].map((el) => el.getAttribute('aria-label')),
      ['会话列表', host.querySelector('[data-testid="mobile-nav-tabs"]')?.getAttribute('aria-label'), '新建话题', '应用与视图', '设置与工具'],
    )

    const zhMenu = await openNavMenu(settingsTrigger, host)
    assert.ok(zhMenu.textContent?.includes('系统设置') && zhMenu.textContent?.includes('工具') && menuItemByText(host, '全部快捷键') !== undefined)
    assert.equal(menuItemByText(host, '模型').getAttribute('data-checked'), 'true')

    await actClick(menuItemByText(host, '全局搜索'))
    await waitForCondition(() => document.querySelector('.palette-modal') !== null)
    await flushMacrotask(0)
    assert.ok(document.querySelector('.palette-modal input') !== null && document.activeElement === document.querySelector('.palette-modal input'))
    await actKey(document.querySelector<HTMLElement>('.palette-modal')!, 'Escape')
    await waitForCondition(() => document.querySelector('.palette-modal') === null)

    await openNavMenu(settingsTrigger, host)
    await actClick(menuItemByText(host, '偏好设置'))
    await waitForCondition(() => host.querySelector('.appearance-preferences-popover') !== null)
    await actKey(host.querySelector<HTMLElement>('.appearance-preferences-popover')!, 'Escape')
    await waitForCondition(() => host.querySelector('.appearance-preferences-popover') === null && document.activeElement === settingsTrigger)

    await openNavMenu(settingsTrigger, host)
    await actClick(menuItemByText(host, '专注模式'))
    await waitForCondition(() => host.querySelector('.helmx-shell.is-focus-mode') !== null)
    await flushMacrotask(0)
    assert.ok(host.querySelector('[data-testid="mobile-bottom-nav"]') === null && host.querySelector('.mobile-nav-toggle') === null)
    assert.ok(host.querySelector('[data-testid="focus-mode-exit-btn"]') !== null && host.querySelector('.mobile-workspace-tab-btn') !== null)
  })

  test('mobile Preferences popover anchors to Settings target inside portalContainer, updates all 5 controls, preserves locale/notify on reset, and returns focus', async () => {
    setMobileViewport(320, 640, true)
    class FakeNotification {
      static permission: NotificationPermission = 'granted'
      static requestPermission = async (): Promise<NotificationPermission> => 'granted'
    }
    ;(globalThis as Record<string, unknown>).Notification = FakeNotification

    const store = makeTestStore({
      locale: 'en', localePreference: 'en', themePreference: 'system', quietNotifyEnabled: false,
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConversation({ id: 1, title: 'Chat 1' })],
      profiles: [{ id: 'assistant', name: 'Assistant' } as never],
    })

    function MobilePrefsHarness(): React.JSX.Element {
      const [prefsOpen, setPrefsOpen] = React.useState(false)
      const [shellEl, setShellEl] = React.useState<HTMLDivElement | null>(null)
      const settingsBtnRef = React.useRef<HTMLButtonElement | null>(null)
      return (
        <HostStoreProviders value={store}><TooltipProvider>
          <AppearancePreferencesSync />
          <div ref={setShellEl} className="helmx-shell has-mobile-bottom-nav"><main className="helmx-main-stage">
            <nav className="mobile-bottom-nav">
              <button ref={settingsBtnRef} type="button" data-testid="mobile-nav-settings-anchor" onClick={() => setPrefsOpen(true)}>Settings</button>
            </nav>
            <AppearanceMenuButton open={prefsOpen} onOpenChange={setPrefsOpen} anchorRef={settingsBtnRef} returnFocusRef={settingsBtnRef}
              hideTrigger menuSide="top" menuAlign="end" sideOffset={8} portalContainer={shellEl} />
          </main></div>
        </TooltipProvider></HostStoreProviders>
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

      for (const label of ['Dark', 'Compact', 'Large', '简体中文']) await clickTabLabel(popover, label)
      await actClick(popover.querySelector<HTMLButtonElement>('[role="switch"]')!)
      await waitForCondition(() => store.getPrefsSlice().quietNotifyEnabled === true)
      assert.deepEqual(
        [store.getPrefsSlice().themePreference, document.documentElement.dataset.density, document.documentElement.dataset.fontSize, store.getPrefsSlice().localePreference],
        ['dark', 'compact', 'lg', 'zh-CN'],
      )

      await actClick(popover.querySelector<HTMLButtonElement>('[data-appearance-reset="true"]')!)
      await waitForCondition(() => store.getPrefsSlice().themePreference === 'system')
      assert.deepEqual(
        [document.documentElement.dataset.density, document.documentElement.dataset.fontSize, store.getPrefsSlice().localePreference, store.getPrefsSlice().quietNotifyEnabled],
        ['standard', 'md', 'zh-CN', true],
      )

      await actKey(popover, 'Escape')
      await waitForCondition(() => shell.querySelector('.appearance-preferences-popover') === null && document.activeElement === anchorBtn)
    } finally { store.dispose() }
  })

  test('ScreenSpec.activity unread done status lights Apps button, expanded Apps menu item, and sidebar rail entry consistently', async () => {
    setMobileViewport(390, 844, true)
    await harness.mountApp('#/c/1', () => harness.getHost()?.querySelector('[data-testid="mobile-bottom-nav"]') !== null, {
      profiles: [{ id: 'assistant', name: 'Assistant' }],
      conversations: [makeShortcutConversation(1, { title: 'Topic 1' })],
      plugins: [makePlugin({ id: 'builtin:workflow', name: 'Workflow', enabled: true, status: 'active' })],
      ui: screenNavPair(
        'builtin:workflow', 'library', 'workflow-library', { en: 'Workflow Library', 'zh-CN': '工作流库' },
        { icon: 'workflow', activity: { doc: 'runs-signal', itemsField: 'activityItems', itemParam: 'run', defaultParams: { tab: 'runs' }, quietNotify: false } },
        { icon: 'workflow', order: 21, quickEntry: true, badge: { doc: 'runs-signal', countField: 'standaloneRunningCount', toneField: 'tone' } },
      ),
    })

    await act(async () => {
      sendPluginDocEvent(harness.getSendEvent(), 2, 'builtin:workflow', 'runs-signal', {
        rev: 2, runningCount: 0, standaloneRunningCount: 0, tone: 'neutral', updatedAt: Date.now(),
        activityItems: [{ id: 'run-done-1', title: 'Deploy', statusTone: 'done', statusLabel: { en: 'Completed', 'zh-CN': '已完成' } }],
      })
    })

    const host = harness.getHost()!
    const appsTrigger = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-apps"]')!
    await waitForCondition(() => appsTrigger.querySelector('.mobile-bottom-nav-dot[data-tone="done"]') !== null)

    await openNavMenu(appsTrigger, host)
    assert.ok(menuItemByText(host, 'Workflow Library').querySelector('.helmx-status-light[data-tone="done"]') !== null)

    await actKey(host.querySelector<HTMLElement>('.mobile-bottom-nav-menu')!, 'Escape')
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') === null)
    await actClick(host.querySelector<HTMLElement>('.mobile-nav-toggle')!)
    await waitForCondition(() => host.querySelector('.helmx-shell.sidebar-open') !== null)
    const wfRailBtn = [...host.querySelectorAll<HTMLButtonElement>('.activity-rail .rail-quick-btn')].find((el) => el.getAttribute('aria-label')?.includes('Workflow Library'))!
    assert.ok(wfRailBtn !== undefined && wfRailBtn.querySelector('.rail-quick-dot[data-tone="done"]') !== null)
  })
  test('drawer rail restores search, spaces, and the tools menu (preferences popover, shortcuts, changelog) while the bottom nav is hidden', async () => {
    setMobileViewport(390, 844, true)
    await harness.mountApp('#/c/1', () => harness.getHost()?.querySelector('[data-testid="mobile-bottom-nav"]') !== null, {
      profiles: [{ id: 'assistant', name: 'Assistant' }],
      conversations: [makeShortcutConversation(1, { title: 'Topic 1' })],
      plugins: [makePlugin({ id: 'builtin:workflow', name: 'Workflow', enabled: true, status: 'active' })],
      ui: screenNavPair('builtin:workflow', 'library', 'workflow-library', { en: 'Workflow Library', 'zh-CN': '工作流库' }, { icon: 'workflow' }, { icon: 'workflow', order: 21, quickEntry: true }),
    })
    const host = harness.getHost()!
    const drawerAside = (): HTMLElement => host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    const railMenuItem = (text: string): HTMLElement =>
      [...document.querySelectorAll<HTMLElement>('.rail-tools-menu [role="menuitem"]')].find((el) => el.textContent?.includes(text))!

    // 底栏可见：精简轨道只保留视图目录与固定视图。
    await actClick(host.querySelector<HTMLElement>('.mobile-nav-toggle')!)
    await waitForCondition(() => host.querySelector('.helmx-shell.sidebar-open') !== null)
    assert.ok(drawerAside().querySelector('button[aria-label="Views space"]') !== null && drawerAside().querySelector('.rail-quick-btn[aria-label="Workflow Library"]') !== null)
    assert.ok(drawerAside().querySelector('.rail-search-btn') === null && drawerAside().querySelector('.rail-more-toggle') === null)
    await actClick(drawerAside().querySelector<HTMLElement>('.mobile-sidebar-close')!)
    await waitForCondition(() => host.querySelector('.helmx-shell.sidebar-open') === null)

    // 软键盘弹出隐藏底栏后：抽屉轨道恢复完整入口，搜索 / 三个空间 / 工具菜单都可达。
    await act(async () => { document.documentElement.setAttribute('data-helmx-keyboard-open', 'true') })
    await waitForCondition(() => host.querySelector('[data-testid="mobile-bottom-nav"]') === null && host.querySelector('.mobile-workspace-tab-btn') !== null)
    await actClick(host.querySelector<HTMLElement>('.mobile-nav-toggle')!)
    await waitForCondition(() => host.querySelector('.helmx-shell.sidebar-open') !== null)
    for (const selector of ['.rail-search-btn', 'button[aria-label="Conversations space"]', 'button[aria-label="Views space"]', 'button[aria-label="Settings space"]', '.activity-rail-footer .rail-more-toggle']) {
      assert.ok(drawerAside().querySelector(selector) !== null, selector)
    }
    await pointerDown(drawerAside().querySelector<HTMLElement>('.rail-more-toggle')!)
    await waitForCondition(() => document.querySelector('.rail-tools-menu [role="menuitem"]') !== null)
    assert.deepEqual([...document.querySelectorAll('.rail-tools-menu [role="menuitem"]')].map((el) => el.textContent?.trim()), ['All shortcuts', 'Preferences', 'Version & updates'])
    await actClick(railMenuItem('Preferences'))
    await waitForCondition(() => document.querySelector('.appearance-preferences-popover') !== null && document.querySelector('.rail-tools-menu') === null)
    await actKey(document.querySelector<HTMLElement>('.appearance-preferences-popover')!, 'Escape')
    await waitForCondition(() => document.querySelector('.appearance-preferences-popover') === null && document.activeElement === drawerAside().querySelector('.rail-more-toggle'))

    // 抽屉内打开全局对话框：抽屉先关闭并把焦点交给仍挂载的汉堡按钮，对话框关闭后焦点回到它（而不是落空到主舞台）。
    const navToggle = host.querySelector<HTMLElement>('.mobile-nav-toggle')!
    await pointerDown(drawerAside().querySelector<HTMLElement>('.rail-more-toggle')!)
    await waitForCondition(() => document.querySelector('.rail-tools-menu [role="menuitem"]') !== null)
    await actClick(railMenuItem('All shortcuts'))
    await waitForCondition(() => document.querySelector('.shortcuts-modal') !== null)
    assert.ok(host.querySelector('.helmx-shell.sidebar-open') === null)
    assert.ok(document.activeElement === document.querySelector<HTMLElement>('.shortcuts-modal') || document.querySelector('.shortcuts-modal')?.contains(document.activeElement) === true)
    await actKey(document.querySelector<HTMLElement>('.shortcuts-modal')!, 'Escape')
    await waitForCondition(() => document.querySelector('.shortcuts-modal') === null)
    assert.ok(document.activeElement === navToggle)

    await actClick(navToggle)
    await waitForCondition(() => host.querySelector('.helmx-shell.sidebar-open') !== null)
    await pointerDown(drawerAside().querySelector<HTMLElement>('.rail-more-toggle')!)
    await waitForCondition(() => document.querySelector('.rail-tools-menu [role="menuitem"]') !== null)
    await actClick(railMenuItem('Version & updates'))
    await waitForCondition(() => document.querySelector('.hub-changelog-modal') !== null)
    await actKey(document.querySelector<HTMLElement>('.hub-changelog-modal')!, 'Escape')
    await waitForCondition(() => document.querySelector('.hub-changelog-modal') === null)
    assert.ok(document.activeElement === navToggle)

    // 抽屉内搜索按钮同样经汉堡按钮闭环。
    await actClick(navToggle)
    await waitForCondition(() => host.querySelector('.helmx-shell.sidebar-open') !== null)
    await actClick(drawerAside().querySelector<HTMLElement>('.rail-search-btn')!)
    await waitForCondition(() => document.querySelector('.palette-modal') !== null)
    await actKey(document.querySelector<HTMLElement>('.palette-modal')!, 'Escape')
    await waitForCondition(() => document.querySelector('.palette-modal') === null)
    assert.ok(host.querySelector('.helmx-shell.sidebar-open') === null && document.activeElement === navToggle)
  })
  test('short landscape viewport hides the bottom nav: drawer rail tools menu still closes the drawer and returns focus to the hamburger', async () => {
    setMobileViewport(390, 400, true)
    await harness.mountApp('#/c/1', () => harness.getHost()?.querySelector('.mobile-nav-toggle') !== null, {
      profiles: [{ id: 'assistant', name: 'Assistant' }],
      conversations: [makeShortcutConversation(1, { title: 'Topic 1' })],
    })
    const host = harness.getHost()!
    await waitForCondition(() => host.querySelector('[data-testid="mobile-bottom-nav"]') === null && host.querySelector('.mobile-workspace-tab-btn') !== null)
    const navToggle = host.querySelector<HTMLElement>('.mobile-nav-toggle')!
    await actClick(navToggle)
    await waitForCondition(() => host.querySelector('.helmx-shell.sidebar-open') !== null)
    const aside = host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    for (const selector of ['.rail-search-btn', 'button[aria-label="Conversations space"]', 'button[aria-label="Settings space"]', '.activity-rail-footer .rail-more-toggle']) assert.ok(aside.querySelector(selector) !== null, selector)
    await pointerDown(aside.querySelector<HTMLElement>('.rail-more-toggle')!)
    await waitForCondition(() => document.querySelector('.rail-tools-menu [role="menuitem"]') !== null)
    await actClick([...document.querySelectorAll<HTMLElement>('.rail-tools-menu [role="menuitem"]')].find((el) => el.textContent?.includes('All shortcuts'))!)
    await waitForCondition(() => document.querySelector('.shortcuts-modal') !== null)
    assert.ok(host.querySelector('.helmx-shell.sidebar-open') === null)
    await actKey(document.querySelector<HTMLElement>('.shortcuts-modal')!, 'Escape')
    await waitForCondition(() => document.querySelector('.shortcuts-modal') === null)
    assert.ok(document.activeElement === navToggle)
  })
  test('mobile New opens the last created role in its default environment, and each notice leads back to the environment draft just displaced (three directories)', async () => {
    setMobileViewport(390, 844, true)
    const review = (id: number): ReturnType<typeof makeConversation> =>
      makeConversation({ id, title: `Review ${id}`, profileId: id === 1 ? 'assistant' : 'coder', nodeId: 'gpu', cwd: `/srv/review-${id}`, createdAt: id * 1000, updatedAt: id * 1000 })
    const uiState = new UiStateStore({ autoBindUnload: false })
    recordLastCreatedProfile(uiState, 'coder')
    uiState.dispose()
    await harness.mountApp('#/c/1', () => harness.getHost()?.querySelector('[data-testid="mobile-nav-new"]') !== null, {
      profiles: [{ id: 'assistant', name: 'Assistant' }, { id: 'coder', name: 'Coder' }], conversations: [review(1), review(2), review(3)],
    })
    const host = harness.getHost()!
    const newBtn = () => host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-new"]')!
    const draftKey = (id: number) => standbyDraftKey({ panel: 'primary', profileId: 'coder', nodeId: 'gpu', cwd: `/srv/review-${id}` })
    const defaultKey = standbyDraftKey({ panel: 'primary', profileId: 'coder' })
    const envHash = (id: number) => `#/a/coder?node=gpu&cwd=${encodeURIComponent(`/srv/review-${id}`)}`
    const onDefault = () => window.location.hash === '#/a/coder'
    const standbyHash = (id: number) => window.location.hash.startsWith('#/a/coder') && window.location.hash.includes(encodeURIComponent(`/srv/review-${id}`))
    const toastMentioning = (cwd: string): HTMLElement | null =>
      [...host.querySelectorAll<HTMLElement>('.toast-item')].find((el) => (el.querySelector('.toast-body')?.textContent ?? '').includes(cwd)) ?? null
    const openConversation = async (id: number) => {
      await navHash(`#/c/${id}`)
      await waitForCondition(() => window.location.hash.startsWith(`#/c/${id}`) && host.querySelector('[data-testid="mobile-nav-new"]') !== null)
    }

    // 新建不继承会话的 gpu · /srv/review-1：待命页落在角色默认环境（没有自定义目录输入框），并留下草稿 D。
    await actClick(newBtn())
    await waitForCondition(() => onDefault())
    assert.ok(host.querySelector('input[aria-label="New conversation working directory"]') === null)
    updateStandbyDraft(defaultKey, { text: 'draft D' })
    // 显式打开的 /srv/review-1 待命页留下草稿 A；从 /srv/review-2 会话新建仍回到默认环境，A 留在原处并得到指向 review-1 的提示。
    await navHash(envHash(1))
    await waitForCondition(() => standbyHash(1))
    updateStandbyDraft(draftKey(1), { text: 'draft A' })
    await openConversation(2)
    await actClick(newBtn())
    await waitForCondition(() => onDefault() && toastMentioning('/srv/review-1') !== null)
    assert.equal(getStandbyDraft(draftKey(1)).text, 'draft A')
    // /srv/review-2 待命页写下草稿 B；第三个会话新建时刚被换出的是 B，提示必须指向 review-2（而不是更早的 A），并能回到 B 的坐标。
    await navHash(envHash(2))
    await waitForCondition(() => standbyHash(2))
    updateStandbyDraft(draftKey(2), { text: 'draft B' })
    await openConversation(3)
    await actClick(newBtn())
    await waitForCondition(() => onDefault() && toastMentioning('/srv/review-2') !== null)
    const latest = toastMentioning('/srv/review-2')!
    assert.ok((latest.querySelector('.toast-title')?.textContent ?? '').includes('Unsent draft on the previous standby page') && (latest.querySelector('.toast-body')?.textContent ?? '').includes('coder still has an unsent draft on the standby page for gpu · /srv/review-2'))
    assert.deepEqual([getStandbyDraft(draftKey(1)).text, getStandbyDraft(draftKey(2)).text, getStandbyDraft(draftKey(3)).text, getStandbyDraft(defaultKey).text], ['draft A', 'draft B', '', 'draft D'])
    await actClick(latest.querySelector<HTMLElement>('.toast-custom-action-btn')!)
    await waitForCondition(() => standbyHash(2))
    assert.equal(getStandbyDraft(draftKey(2)).text, 'draft B')
  })
})
