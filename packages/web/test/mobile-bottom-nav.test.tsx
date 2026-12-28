import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { clickAndWait, dismissWithEscape, navigateHash, selectTab } from './helpers/shell-interactions.js'
import { createViewport } from './helpers/shell-viewport.js'
import { sendEvent } from './helpers/shell-api.js'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { groupDirectoryFixture } from './helpers/overview-harness.js'
import { screenNavPair } from './helpers/shell-catalog.js'
import { UiStateStore } from '@helmx/ui'
import { recordLastCreatedProfile } from '../src/profiles/last-created-profile.js'
import {
  MOBILE_KEYBOARD_SHRINK_THRESHOLD_PX, activeMobileBottomNavTab, formatMobileNavTabCount,
  isVisualViewportKeyboardOpen,
} from '../src/shell/mobile-bottom-nav-model.js'
import { getStandbyDraft, standbyDraftKey, updateStandbyDraft } from '../src/conversation/agent-standby/standby-drafts.js'
import { isSwipeExcludedTarget } from '../src/shell/mobile-drawer-gesture.js'
import { createEmptyWorkspaceTabsState } from '../src/shell/workspace-tabs-model.js'
import { actClick, actKey, actType, flushMacrotask, waitForCondition } from './helpers/dom-harness.js'
import { actHashChange, actPointerDown, actSwipe, clickMenuItem, findByRole, getByRole, openListboxAndClick, openMenuAndClick, queryAllByRole } from './helpers/dom-interactions.js'
import { typeComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { createShellRoot } from './helpers/shell-root.js'
import { createShortcutsAppHarness, dispatchWindowKey, makeShortcutConversation, type FetchHarnessOptions } from './helpers/shortcuts-harness.js'

const { App } = await import('../src/App.js')
const { MobileBottomNav } = await import('../src/shell/MobileBottomNav.js')
const { MobileWorkspaceTabControls } = await import('../src/shell/MobileWorkspaceTabControls.js')
const { AppearanceMenuButton } = await import('../src/ui/AppearanceMenuButton.js')
const { AppearancePreferencesSync } = await import('../src/ui/AppearancePreferencesSync.js')
const harness = createShortcutsAppHarness(undefined, App)

const origThemeAttr = document.documentElement.getAttribute('data-theme')
const origNotification = (globalThis as Record<string, unknown>).Notification
const viewport = createViewport()
const setMobileViewport = (width = 390, height = 844, coarse = true) => viewport.set(width, coarse, height)

const sendPluginDocEvent = (seq: number, pluginId: string, name: string, value: unknown): void => {
  sendEvent(harness.getSendEvent(), seq, { type: 'plugin.doc.updated', doc: { pluginId, name, value } })
}

async function mountChat(options: FetchHarnessOptions, ready = '[data-testid="mobile-bottom-nav"]') {
  await harness.mountApp('#/c/1', () => !!harness.getHost()?.querySelector(ready), {
    conversations: [makeShortcutConversation(1, { title: 'Topic 1' })], ...options,
  })
  return harness.getHost()!
}

async function openGlobalOverview(host: HTMLElement, hash = '#/overview') {
  await clickAndWait(host.querySelector('[data-testid="mobile-nav-chats"]'), () => window.location.hash === hash)
  assert.ok(!host.querySelector('.sidebar-open'))
}

async function openChats(host: HTMLElement) {
  const hash = window.location.hash
  const count = host.querySelector('[data-testid="mobile-nav-tabs"]')!.getAttribute('data-tab-count')
  await clickAndWait(host.querySelector('[data-testid="mobile-nav-chats"]'), () => !!host.querySelector('.sidebar-open .sidebar-topic-actions'))
  assert.equal(window.location.hash, hash)
  assert.equal(host.querySelector('[data-testid="mobile-nav-tabs"]')!.getAttribute('data-tab-count'), count)
  return host.querySelector<HTMLElement>('aside.helmx-sidebar[role="dialog"]')!
}

async function returnToChat(host: HTMLElement) {
  if (window.location.hash !== '#/overview') await openGlobalOverview(host)
  const drawer = await openChats(host)
  await clickAndWait(drawer.querySelector('[data-conversation-id="1"] .sidebar-overview-open'),
    () => window.location.hash === '#/c/1' && !host.querySelector('.sidebar-open'))
}

async function openDrawer(host: HTMLElement) {
  await clickAndWait(host.querySelector('.mobile-nav-toggle'), () => host.querySelector('.helmx-shell.sidebar-open') !== null)
  return host.querySelector<HTMLElement>('aside.helmx-sidebar')!
}

async function checkDrawerTools(host: HTMLElement, drawer: HTMLElement) {
  for (const selector of ['.rail-search-btn', 'button[aria-label="Conversations space"]', 'button[aria-label="Views space"]', 'button[aria-label="Settings space"]', '.activity-rail-footer .rail-more-toggle']) {
    assert.ok(drawer.querySelector(selector) !== null, selector)
  }
  await openMenuAndClick(drawer.querySelector('.rail-more-toggle'), 'All shortcuts')
  await dismissDrawerDialog(host, '.shortcuts-modal')
}

// 抽屉先关闭，弹窗关闭后焦点异步归还给仍挂载的汉堡按钮。
async function dismissDrawerDialog(host: HTMLElement, selector: string) {
  const navToggle = host.querySelector('.mobile-nav-toggle')!
  await waitForCondition(() => document.querySelector(selector) !== null)
  const modal = document.querySelector<HTMLElement>(selector)!
  assert.ok(host.querySelector('.helmx-shell.sidebar-open') === null)
  assert.ok(modal.contains(document.activeElement))
  await dismissWithEscape(modal, () => document.querySelector(selector) === null && document.activeElement === navToggle)
  assert.ok(host.querySelector('.helmx-shell.sidebar-open') === null)
}

const standalone = createShellRoot()

afterEach(() => {
  standalone.dispose()
  document.documentElement.removeAttribute('data-helmx-keyboard-open')
  delete document.documentElement.dataset.density
  delete document.documentElement.dataset.fontSize
  if (origThemeAttr === null) document.documentElement.removeAttribute('data-theme')
  else document.documentElement.setAttribute('data-theme', origThemeAttr)
  if (origNotification === undefined) delete (globalThis as Record<string, unknown>).Notification
  else (globalThis as Record<string, unknown>).Notification = origNotification
  for (const k of ['helmx:locale', 'helmx:theme', 'helmx:quiet-notify']) localStorage.removeItem(k)
  viewport.restore()
  harness.cleanup()
})

describe('mobile-bottom-nav', () => {
  test('pure helpers map every ResolvedTarget, format tab counts, and detect soft keyboard', () => {
    for (const [target, expected] of [
      [{ kind: 'conversation', conversationId: 1 }, 'conversations'],
      [{ kind: 'overview' }, 'conversations'],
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

    assert.equal(isVisualViewportKeyboardOpen(844, 844 - MOBILE_KEYBOARD_SHRINK_THRESHOLD_PX - 1), true)
    assert.equal(isVisualViewportKeyboardOpen(844, 844), false)
  })

  test('App on mobile viewport renders Chats / Tabs / New / Apps / Settings, deduplicates topbar [N], and restores topbar [N] when hidden', async () => {
    setMobileViewport()
    const host = await mountChat({
      conversations: [
        makeShortcutConversation(1, { title: 'Topic 1' }),
        makeShortcutConversation(2, { title: 'Topic 2', status: 'blocked', pendingAskCount: 1 }),
      ],
      plugins: [makePlugin({ id: 'notes', name: 'Notes', enabled: true, status: 'active' })],
      ui: screenNavPair('notes', 'index', 'notes', { en: 'Notes App', 'zh-CN': '笔记应用' }),
    })

    const nav = host.querySelector<HTMLElement>('[data-testid="mobile-bottom-nav"]')!
    assert.ok(nav !== null && host.querySelector('.helmx-shell.has-mobile-bottom-nav') !== null && host.querySelector('.mobile-workspace-tab-btn') === null)
    assert.deepEqual([...nav.querySelectorAll<HTMLButtonElement>('button[data-testid]')].map((b) => b.getAttribute('data-testid')),
      ['mobile-nav-chats', 'mobile-nav-tabs', 'mobile-nav-new', 'mobile-nav-apps', 'mobile-nav-settings'])

    const chatsBtn = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-chats"]')!
    assert.ok(isSwipeExcludedTarget(chatsBtn, host) && chatsBtn.getAttribute('aria-current') === 'page')
    assert.ok(chatsBtn.querySelector('.mobile-bottom-nav-dot[data-tone="blocked"]'))
    assert.ok(host.querySelector('.mobile-nav-toggle .mobile-nav-dot[data-tone="blocked"]'))

    const tabsBtn = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-tabs"]')!
    assert.ok(tabsBtn.getAttribute('data-tab-count') === '1' && tabsBtn.querySelector('.mobile-bottom-nav-dot[data-tone="blocked"]') !== null)

    await navigateHash('#/c/2', () => tabsBtn.getAttribute('data-tab-count') === '2' && tabsBtn.querySelector('.mobile-bottom-nav-dot') === null)

    await navigateHash('#/c/1', () => tabsBtn.querySelector('.mobile-bottom-nav-dot[data-tone="blocked"]') !== null)

    tabsBtn.focus()
    await actClick(tabsBtn)
    const taskView = host.querySelector<HTMLElement>('.task-view')!
    assert.ok(taskView !== null && tabsBtn.getAttribute('aria-pressed') === 'true')
    // 移动端复用底部 MobileSheet：根 .task-view 即 role=dialog，标题 Task view，默认落在「已打开」Scope，行数从紧凑标签行读
    assert.ok(getByRole(document, 'dialog', { name: 'Task view' }) === taskView && taskView.matches('[data-mode="open"]'))
    assert.deepEqual([...taskView.querySelectorAll('.helmx-mobile-sheet-body .helmx-tab-switcher-row[data-tab-key]')].map((el) => el.getAttribute('data-tab-key')).sort(), ['c/1', 'c/2'])
    assert.ok(taskView.querySelectorAll('.helmx-tab-switcher-row .helmx-tab-switcher-item').length === 2 && taskView.querySelectorAll('.helmx-tab-switcher-row .helmx-tab-switcher-close').length === 2 && taskView.querySelector('.helmx-tab-switcher-more-btn') !== null)
    await dismissWithEscape(taskView, () => host.querySelector('.task-view') === null && document.activeElement === tabsBtn)

    // 卡片主按钮即移动端切换入口：切到 c/2 后视图关闭，触发按钮回到未按下态
    await actClick(tabsBtn)
    await actClick(host.querySelector<HTMLElement>('.task-view .helmx-tab-switcher-row[data-tab-key="c/2"] .helmx-tab-switcher-item')!)
    await waitForCondition(() => window.location.hash === '#/c/2' && host.querySelector('.task-view') === null)
    assert.equal(tabsBtn.getAttribute('aria-pressed'), 'false')
    await navigateHash('#/c/1', () => window.location.hash === '#/c/1')

    await openGlobalOverview(host)
    assert.equal(chatsBtn.getAttribute('aria-current'), 'page')
    await returnToChat(host)

    await clickAndWait(host.querySelector<HTMLElement>('[data-testid="mobile-nav-new"]'), () => window.location.hash.startsWith('#/a/assistant'))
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

  test('Chats navigates to the overview, then opens the drawer with focus return and keeps the prior standby draft', async () => {
    setMobileViewport()
    const host = await mountChat({})
    await navigateHash('#/settings/models', () => !!host.querySelector('.settings-nav'))
    const chats = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-chats"]')!
    assert.equal(chats.getAttribute('aria-label'), 'Open conversation overview')
    assert.equal(chats.hasAttribute('aria-haspopup'), false)
    await openGlobalOverview(host)
    assert.equal(chats.getAttribute('aria-haspopup'), 'dialog')
    const drawer = await openChats(host)
    assert.ok(document.activeElement === drawer)
    await dismissWithEscape(drawer, () => document.activeElement === chats)
    assert.equal(window.location.hash, '#/overview')
    await act(async () => window.history.back())
    await waitForCondition(() => window.location.hash === '#/settings/models' && !!host.querySelector('.settings-nav'))

    const hash = '#/a/assistant?node=gpu&cwd=%2Fwork'
    const selector = '.agent-standby-pane textarea.composer-textarea'
    await navigateHash(hash, () => !!host.querySelector('.agent-standby-pane'))
    await typeComposerText(await waitForComposerEditor(host, selector), 'keep this draft')
    await openGlobalOverview(host)
    await act(async () => window.history.back())
    await waitForCondition(() => window.location.hash === hash)
    assert.equal((await waitForComposerEditor(host, selector)).value, 'keep this draft')
  })

  test.each([390, 1280])('定位命令在 %ipx 展开侧栏并聚焦当前会话', async width => {
    setMobileViewport(width, 844, width < 860)
    const mobile = width < 860
    const host = await mountChat({}, mobile ? undefined : '.helmx-sidebar')
    if (!mobile) {
      await act(async () => { dispatchWindowKey({ key: 'b', ctrlKey: true }) })
      assert.ok(host.querySelector('.helmx-shell.sidebar-collapsed'))
    }
    await act(async () => { dispatchWindowKey({ key: 'k', ctrlKey: true }) })
    const input = await findByRole(document.body, 'combobox', { selector: 'input[role="combobox"]' })
    await actType(input as HTMLInputElement, 'Locate current conversation')
    const command = await findByRole(document.body, 'option', { name: 'Locate current conversation' })
    await actClick(command)
    const openSidebar = mobile ? '.sidebar-open .helmx-sidebar' : '.helmx-shell:not(.sidebar-collapsed) .helmx-sidebar'
    const target = () => host.querySelector<HTMLElement>(`${openSidebar} [data-conversation-id="1"] .nav-open`)
    await waitForCondition(() => !!target() && document.activeElement === target())
    assert.equal(window.location.hash, '#/c/1')
  })

  test('Chats restores the global overview filter from a fixed project overview and keeps the drawer filter across apps', async () => {
    setMobileViewport()
    const { plugins, uiContributions, pluginDocs } = groupDirectoryFixture()
    const host = await mountChat({
      plugins: [...plugins, makePlugin({ id: 'notes' })],
      ui: [
        ...uiContributions, { pluginId: 'demo:teams', surface: 'screen', spec: { id: 'list', label: 'Teams' } },
        ...screenNavPair('notes', 'index', 'notes', { en: 'Notes', 'zh-CN': '笔记' }, {}, { quickEntry: true }),
      ],
      conversations: [makeShortcutConversation(1), makeShortcutConversation(3)],
    })
    await act(async () => sendPluginDocEvent(2, 'demo:teams', 'roster', pluginDocs['demo:teams/roster']))
    await actHashChange('#/views/demo:teams/list?sp.teamId=a')
    assert.ok(host.querySelector('[data-testid="mobile-nav-apps"].active'))
    await openGlobalOverview(host)
    const globalHash = '#/overview?sp.bucket=running'
    const projectHash = '#/overview?sp.scope=groups%3Ademo%3Ateams%2Froster%2Fa&sp.fixed=1'
    await actHashChange(globalHash)
    await actHashChange(projectHash)
    const tabs = host.querySelector('[data-testid="mobile-nav-tabs"]')!
    const count = tabs.getAttribute('data-tab-count')
    await openGlobalOverview(host, globalHash)
    assert.equal(tabs.getAttribute('data-tab-count'), count)
    const group = await openChats(host)
    assert.ok(group.querySelector('[data-conversation-id="1"]') && group.querySelector('[data-conversation-id="3"]'))
    await actClick(group.querySelector('[data-conversation-id="1"] .sidebar-project-tag'))
    assert.ok(group.querySelector('[data-conversation-id="1"]') && !group.querySelector('[data-conversation-id="3"]'))
    await actClick(group.querySelector('.mobile-sidebar-close'))
    await actHashChange('#/views/notes/index?sp.folder=work')
    await openGlobalOverview(host, globalHash)
    const filtered = await openChats(host)
    assert.ok(filtered.querySelector('[data-conversation-id="1"]') && !filtered.querySelector('[data-conversation-id="3"]'))
    await clickAndWait(filtered.querySelector('.rail-quick-btn[aria-label="Notes"]'), () => !host.querySelector('.sidebar-open'))
    assert.equal(window.location.hash, '#/views/notes/index?sp.folder=work')
    assert.ok((await openDrawer(host)).querySelector('.sidebar-group'))
  })

  test('Chats yields to the pinned multi-document sidebar without dismissing the drawer', async () => {
    setMobileViewport()
    const host = await mountChat({ plugins: [makePlugin({ id: 'docs' })], ui: screenNavPair('docs', 'library', 'docs',
      { en: 'Library', 'zh-CN': '文档库' }, { workspaceTabs: { keyParams: ['path'], requiredKeyParams: ['path'] } }, { quickEntry: true }) })
    await openGlobalOverview(host)
    for (const hash of ['#/views/docs/library', '#/views/docs/library?sp.path=notes']) {
      if (hash.includes('?')) {
        await actHashChange(hash)
        await openGlobalOverview(host)
      }
      const drawer = await openChats(host)
      await clickAndWait(drawer.querySelector('.rail-quick-btn[aria-label="Library"]'), () => window.location.hash === hash && !drawer.querySelector('.sidebar-topic-actions'))
      assert.ok(drawer.isConnected && host.querySelector('.sidebar-open .sidebar-group'))
      await clickAndWait(drawer.querySelector('.mobile-sidebar-close'), () => !host.querySelector('.sidebar-open'))
    }
  })

  test('New from a drawer, its role picker and the create sheet returns focus to the same project editor', async () => {
    setMobileViewport()
    const { plugins, uiContributions, pluginDocs } = groupDirectoryFixture()
    const pluginId = 'demo:teams'
    const host = await mountChat({
      conversations: [makeShortcutConversation(3)],
      plugins,
      profiles: [{ id: 'assistant', name: 'Assistant' }, { id: 'coder', name: 'Coder' }],
      ui: [
        ...uiContributions,
        { pluginId, surface: 'screen', spec: { id: 'list', label: 'Teams' } },
        { pluginId, surface: 'commandPalette', spec: { id: 'create', title: 'Create team', create: true, target: 'screen:demo:teams/list?create=1' } },
      ],
    })
    await act(async () => sendPluginDocEvent(2, pluginId, 'roster', { ...pluginDocs['demo:teams/roster'], byConversation: {} }))
    await actHashChange('#/overview?sp.scope=groups%3Ademo%3Ateams%2Froster%2Fa&sp.fixed=1')
    const editor = await waitForComposerEditor(host, '.agent-standby-embedded textarea.composer-textarea')
    const hash = window.location.hash
    await typeComposerText(editor, 'review this change')
    const checkFocus = async () => {
      await flushMacrotask(0)
      assert.ok(!host.querySelector('.sidebar-open') && document.activeElement === editor)
      assert.equal(window.location.hash, hash)
      assert.equal(editor.value, 'review this change')
    }
    const drawer = await openDrawer(host)
    await actClick(drawer.querySelector('.sidebar-filter-toggle'))
    await openListboxAndClick(drawer.querySelector('[aria-label="Filter by project"]'), 'Alpha')
    await actClick(drawer.querySelector('.sidebar-new-topic-btn'))
    await checkFocus()
    await openListboxAndClick((await openDrawer(host)).querySelector('.new-topic-profile-trigger'), 'Coder')
    await checkFocus()
    await actClick(host.querySelector('[data-testid="mobile-nav-new"]'))
    await actClick(host.querySelector('.helmx-mobile-action-sheet-item'))
    await checkFocus()
    await openListboxAndClick((await openDrawer(host)).querySelector('.new-topic-profile-trigger'), 'Assistant')
    await waitForCondition(() => !!host.querySelector('.agent-standby-pane[data-agent="assistant"]'))
    assert.equal(window.location.hash, '#/a/assistant/scope/demo:teams/a?node=remote&cwd=%2Fwork%2Ftools')
  })

  test('New offers plugin creation from a chat, preserves its draft, and returns to one tap when the plugin is disabled', async () => {
    setMobileViewport()
    const notes = makePlugin({ id: 'notes', name: 'Notes', enabled: true, status: 'active' })
    const host = await mountChat({
      conversations: [makeShortcutConversation(1)],
      plugins: [notes],
      ui: [
        ...screenNavPair('notes', 'index', 'notes', { en: 'Notes', 'zh-CN': '笔记' }),
        { pluginId: 'notes', surface: 'commandPalette', spec: { id: 'create-note', title: 'New note', create: true, createLabel: 'Note', target: 'screen:notes/index?create=1' } },
        { pluginId: 'notes', surface: 'commandPalette', spec: { id: 'new-note', title: 'New note in this folder', target: 'command:new-note' } },
      ],
    }, '[data-testid="mobile-nav-new"][aria-haspopup="dialog"]')
    const newTrigger = () => host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-new"]')!
    const sheet = () => host.querySelector<HTMLElement>('.helmx-mobile-sheet[role="dialog"]:has(.helmx-mobile-action-sheet-items)')
    const actions = () => [...(sheet()?.querySelectorAll<HTMLButtonElement>('button.helmx-mobile-action-sheet-item') ?? [])]
    const openSheet = async () => {
      await clickAndWait(newTrigger(), () => sheet() !== null)
    }
    const draft = 'Unsent conversation draft'
    await typeComposerText(await waitForComposerEditor(host), draft)
    await act(async () => newTrigger().focus())
    await openSheet()
    assert.deepEqual(actions().map((item) => [item.textContent, item.getAttribute('aria-label')]), [['Conversation', 'New conversation'], ['Note', 'New note']])
    assert.equal(window.location.hash, '#/c/1')
    await dismissWithEscape(sheet()!, () => sheet() === null && document.activeElement === newTrigger())

    await openSheet()
    const backdrop = host.querySelector<HTMLElement>('.helmx-mobile-sheet-backdrop')!
    await flushMacrotask()
    await actPointerDown(backdrop)
    await clickAndWait(backdrop, () => sheet() === null && document.activeElement === newTrigger())

    await openSheet()
    await clickAndWait(sheet()!.querySelector('button[aria-label="Close"]'), () => sheet() === null && document.activeElement === newTrigger())
    assert.equal(window.location.hash, '#/c/1')

    await openSheet()
    await clickAndWait(actions()[1]!, () => window.location.hash === '#/views/notes/index?sp.create=1' && sheet() === null)
    await returnToChat(host)
    assert.equal((await waitForComposerEditor(host)).value, draft)

    await openSheet()
    await clickAndWait(actions()[0]!, () => window.location.hash === '#/a/assistant')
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
        sendEvent(harness.getSendEvent(), seq++, event)
      })
      await waitForCondition(() => actions().length === count)
      assert.equal(actions()[0]?.textContent, 'Conversation')
      assert.equal(actions()[1]?.textContent, 'Create 0')
    }
    await act(async () => {
      const event = { type: 'plugin.changed', plugin: { ...notes, enabled: false, status: 'disabled' }, ui: [] }
      sendEvent(harness.getSendEvent(), seq, event)
    })
    await waitForCondition(() => sheet() === null && !newTrigger().hasAttribute('aria-haspopup'))
    await returnToChat(host)
    await clickAndWait(newTrigger(), () => window.location.hash === '#/a/assistant')
  })

  test('short landscape viewport keeps the task view trigger in the top bar', async () => {
    setMobileViewport(740, 360)
    const host = await mountChat({ conversations: undefined }, '.mobile-workspace-tab-btn')
    assert.ok(host.querySelector('.mobile-bottom-nav') === null)
    await clickAndWait(host.querySelector('.mobile-workspace-tab-btn'), () => host.querySelector('.task-view') !== null)
    assert.ok(getByRole(document, 'dialog', { name: 'Task view' }) === host.querySelector('.task-view'))
  })

  test('MobileBottomNav + MobileWorkspaceTabControls handle 0 tabs gracefully and switch en <-> zh-CN cleanly', async () => {
    setMobileViewport(360, 740, true)
    const store = makeTestStore({
      localePreference: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConversation({ id: 1, title: 'Chat 1' })],
      profiles: [{ id: 'assistant', name: 'Assistant' }],
    })
    const clearTabs = () => store.commit({ workspaceTabs: createEmptyWorkspaceTabsState() })
    clearTabs()

    function Harness(): React.JSX.Element {
      const [switcherOpen, setSwitcherOpen] = React.useState(false)
      return (
        <div className="helmx-shell has-mobile-bottom-nav"><main className="helmx-main-stage">
          <MobileWorkspaceTabControls open={switcherOpen} onOpenChange={setSwitcherOpen} hideTopbarTabCount inlineDialog><div>Body</div></MobileWorkspaceTabControls>
          <MobileBottomNav tabSwitcherOpen={switcherOpen} onOpenTabSwitcher={() => setSwitcherOpen(true)} />
        </main></div>
      )
    }

    const host = await standalone.render(store, <Harness />, true)
    const zeroTabsBtn = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-tabs"]')!
    assert.ok(zeroTabsBtn.getAttribute('data-tab-count') === '0' && zeroTabsBtn.getAttribute('data-empty') === 'true' && zeroTabsBtn.classList.contains('is-empty') && zeroTabsBtn.querySelector('.mobile-bottom-nav-dot') === null)

    await actClick(zeroTabsBtn)
    const emptyView = host.querySelector<HTMLElement>('.task-view')!
    // 0 个标签页：底部 MobileSheet 仍可打开，Scope 分段齐全且默认落在「已打开」，行数从紧凑标签行读（无标签行）
    assert.ok(emptyView !== null && getByRole(document, 'dialog', { name: 'Task view' }) === emptyView)
    assert.ok(emptyView.querySelectorAll('.helmx-tab-switcher-row').length === 0)
    assert.ok(emptyView.querySelector('[data-task-scope="activity"]') !== null && emptyView.querySelector('[data-task-scope="open"]') !== null && emptyView.matches('[data-mode="open"]'))
    assert.ok(emptyView.textContent?.includes('No open tabs') === true)
    await actKey(emptyView, 'Escape')
    await flushMacrotask(0)
    assert.ok(host.querySelector('.task-view') === null)

    await act(async () => { store.setLocale('zh-CN'); clearTabs() })
    assert.equal(host.querySelectorAll('.mobile-bottom-nav-label').length, 0)
    assert.deepEqual([...host.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-bottom-nav"] button[data-testid]')].map((el) => el.getAttribute('title')),
      ['会话', '已打开标签页（0）', '新建', '应用', '设置'])
    await actClick(zeroTabsBtn)
    const zhView = host.querySelector<HTMLElement>('.task-view')!
    assert.ok(getByRole(document, 'dialog', { name: '任务视图' }) === zhView && zhView.textContent?.includes('暂无已打开标签页') === true)

    await actKey(zhView, 'Escape')
    await flushMacrotask(0)
    await actPointerDown(host.querySelector('[data-testid="mobile-nav-apps"]'))
    const appsMenu = await findByRole(document, 'menu')
    assert.ok(appsMenu.textContent?.includes('暂无可用视图') === true)
  })

  test('Apps and Settings menus with active state, badges, zh-CN/en labels, focus, and gesture mutual exclusion', async () => {
    setMobileViewport(320, 640, true)
    const host = await mountChat({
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
      sendPluginDocEvent(2, 'notes', 'summary', { unread: 4, tone: 'warn' })
      sendPluginDocEvent(3, 'monitor', 'state', { running: true, tone: 'ok' })
    })

    const appsTrigger = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-apps"]')!
    await waitForCondition(() => appsTrigger.querySelector('.mobile-bottom-nav-dot[data-tone="blocked"]') !== null)

    await actPointerDown(appsTrigger)
    const menuContent = await findByRole(host, 'menu')
    assert.equal(menuContent.getAttribute('data-swipe-ignore'), 'true')
    await actSwipe(host.querySelector<HTMLElement>('.helmx-main-stage')!, [[80, 320], [110, 321], [190, 322]], 100)
    assert.equal(host.querySelector('.helmx-shell')!.classList.contains('sidebar-open'), false)

    const menuItems = queryAllByRole(menuContent, 'menuitem')
    const notesItem = getByRole(menuContent, 'menuitem', { name: 'Notes App' })
    const monitorItem = getByRole(menuContent, 'menuitem', { name: 'Live Monitor' })
    assert.ok(menuItems.length === 2 && notesItem.querySelector('.mobile-bottom-nav-menu-count')?.textContent === '4')
    assert.ok(notesItem.querySelector('.helmx-status-light[data-tone="blocked"]') !== null && monitorItem.querySelector('.helmx-status-light[data-tone="done"]') !== null)

    await actKey(menuContent, 'Escape')
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') === null && document.activeElement === appsTrigger)

    await actKey(appsTrigger, 'Enter')
    await findByRole(host, 'menu')
    await clickMenuItem(getByRole(host, 'menuitem', { name: 'Notes App' }))
    await waitForCondition(() => window.location.hash.startsWith('#/views/notes/index'))
    assert.ok(appsTrigger.classList.contains('active'))
    // Radix 只在触发器持有焦点时用键盘打开菜单；菜单项选中后的焦点归还可能晚于路由跳转，等它落定再按 Enter。
    await waitForCondition(() => document.activeElement === appsTrigger)
    await actPointerDown(appsTrigger)
    const checkedAppsMenu = await findByRole(host, 'menu')
    assert.equal(getByRole(checkedAppsMenu, 'menuitem', { name: 'Notes App' }).getAttribute('data-checked'), 'true')
    await actKey(checkedAppsMenu, 'Escape')
    // Radix 关闭菜单后的焦点归还排在本轮渲染之后的宏任务里，且可能被下一次菜单切换取消；等它真正落回触发器。
    await waitForCondition(() => host.querySelector('.mobile-bottom-nav-menu') === null && document.activeElement === appsTrigger)

    const settingsTrigger = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-settings"]')!
    // Radix 只在触发器持有焦点时才响应键盘打开。
    settingsTrigger.focus({ preventScroll: true })
    await actKey(settingsTrigger, 'Enter')
    const settingsMenu = await findByRole(host, 'menu')
    for (const label of ['Models & credentials', 'Plugin Center', 'Global search', 'Preferences', 'All shortcuts']) {
      assert.ok(getByRole(settingsMenu, 'menuitem', { name: label }) !== null, label)
    }
    await clickMenuItem(getByRole(settingsMenu, 'menuitem', { name: 'Models & credentials' }))
    await waitForCondition(() => window.location.hash.startsWith('#/settings/models'))

    // 「全部快捷键」收进设置菜单：底栏可见时抽屉轨道不再带工具菜单，快捷键总览仍一键可达。
    await openMenuAndClick(settingsTrigger, 'All shortcuts', { scope: host })
    await waitForCondition(() => document.querySelector('.shortcuts-modal') !== null && host.querySelector('.mobile-bottom-nav-menu') === null)
    await actKey(document.querySelector<HTMLElement>('.shortcuts-modal')!, 'Escape')
    await waitForCondition(() => document.querySelector('.shortcuts-modal') === null)
    // 菜单项已卸载，对话框关闭后焦点仍回到仍在挂载的「设置」触发器。
    assert.ok(document.activeElement === settingsTrigger)

    // 底栏可见时抽屉轨道不重复底栏：偏好 / 搜索 / 设置空间由「设置」菜单承担，抽屉里不再有第二个偏好按钮。
    await openMenuAndClick(settingsTrigger, 'Preferences', { scope: host })
    await waitForCondition(() => host.querySelector('.appearance-preferences-popover') !== null)
    await selectTab(getByRole(host.querySelector('.appearance-preferences-popover')!, 'tab', { name: '简体中文', exact: true }))
    await actKey(host.querySelector<HTMLElement>('.appearance-preferences-popover')!, 'Escape')
    await waitForCondition(() => host.querySelector('.appearance-preferences-popover') === null && document.activeElement === settingsTrigger)

    const compactDrawer = await openDrawer(host)
    assert.ok(compactDrawer.querySelector('.rail-search-btn') === null && compactDrawer.querySelector('.activity-rail-footer') === null && compactDrawer.querySelector('.rail-more-toggle') === null && compactDrawer.querySelector('.sidebar-appearance-toggle') === null)
    assert.ok(compactDrawer.querySelector('button[aria-label="Conversations space"]') === null && compactDrawer.querySelector('button[aria-label="Settings space"]') === null)
    await actClick(compactDrawer.querySelector<HTMLElement>('.mobile-sidebar-close')!)
    await waitForCondition(() => host.querySelector('.helmx-shell.sidebar-open') === null && host.querySelector('[data-testid="mobile-nav-tabs"]')?.getAttribute('title')?.includes('标签页') === true)
    assert.equal(host.querySelectorAll('[data-testid="mobile-bottom-nav"] .mobile-bottom-nav-label').length, 0)
    assert.deepEqual(
      [...host.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-bottom-nav"] button[data-testid]')].map((el) => el.getAttribute('aria-label')),
      ['打开会话总览', host.querySelector('[data-testid="mobile-nav-tabs"]')?.getAttribute('aria-label'), '新建话题', '应用与视图', '设置与工具'],
    )

    await actPointerDown(settingsTrigger)
    const zhMenu = await findByRole(host, 'menu')
    assert.ok(zhMenu.textContent?.includes('系统设置') && zhMenu.textContent?.includes('工具') && getByRole(zhMenu, 'menuitem', { name: '全部快捷键' }) !== null)
    assert.equal(getByRole(zhMenu, 'menuitem', { name: '模型' }).getAttribute('data-checked'), 'true')

    await clickMenuItem(getByRole(zhMenu, 'menuitem', { name: '全局搜索' }))
    await waitForCondition(() => document.querySelector('.palette-modal') !== null)
    await flushMacrotask(0)
    assert.ok(document.querySelector('.palette-modal input') !== null && document.activeElement === document.querySelector('.palette-modal input'))
    await dismissWithEscape(document.querySelector<HTMLElement>('.palette-modal')!, () => document.querySelector('.palette-modal') === null)

    await openMenuAndClick(settingsTrigger, '偏好设置', { scope: host })
    await waitForCondition(() => host.querySelector('.appearance-preferences-popover') !== null)
    await actKey(host.querySelector<HTMLElement>('.appearance-preferences-popover')!, 'Escape')
    await waitForCondition(() => host.querySelector('.appearance-preferences-popover') === null && document.activeElement === settingsTrigger)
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
      profiles: [{ id: 'assistant', name: 'Assistant' }],
    })

    function MobilePrefsHarness(): React.JSX.Element {
      const [prefsOpen, setPrefsOpen] = React.useState(false)
      const [shellEl, setShellEl] = React.useState<HTMLDivElement | null>(null)
      const settingsBtnRef = React.useRef<HTMLButtonElement | null>(null)
      return (
        <>
          <AppearancePreferencesSync />
          <div ref={setShellEl} className="helmx-shell has-mobile-bottom-nav"><main className="helmx-main-stage">
            <nav className="mobile-bottom-nav">
              <button ref={settingsBtnRef} type="button" data-testid="mobile-nav-settings-anchor" onClick={() => setPrefsOpen(true)}>Settings</button>
            </nav>
            <AppearanceMenuButton open={prefsOpen} onOpenChange={setPrefsOpen} anchorRef={settingsBtnRef} returnFocusRef={settingsBtnRef}
              hideTrigger menuSide="top" menuAlign="end" sideOffset={8} portalContainer={shellEl} />
          </main></div>
        </>
      )
    }

    const host = await standalone.render(store, <MobilePrefsHarness />, true)
    const shell = host.querySelector<HTMLElement>('.helmx-shell')!
    const anchorBtn = shell.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-settings-anchor"]')!
    anchorBtn.focus()
    await clickAndWait(anchorBtn, () => shell.querySelector('.appearance-preferences-popover') !== null)

    const popover = shell.querySelector<HTMLElement>('.appearance-preferences-popover')!
    assert.equal(popover.getAttribute('data-swipe-ignore'), 'true')

    for (const label of ['Dark', 'Compact', 'Large', '简体中文']) await selectTab(getByRole(popover, 'tab', { name: label, exact: true }))
    await clickAndWait(popover.querySelector<HTMLButtonElement>('[role="switch"]')!, () => store.getPrefsSlice().quietNotifyEnabled === true)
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
  })

  test('ScreenSpec.activity unread done status lights Apps button, expanded Apps menu item, and sidebar rail entry consistently', async () => {
    setMobileViewport()
    const host = await mountChat({
      plugins: [makePlugin({ id: 'builtin:workflow', name: 'Workflow', enabled: true, status: 'active' })],
      ui: screenNavPair(
        'builtin:workflow', 'library', 'workflow-library', { en: 'Workflow Library', 'zh-CN': '工作流库' },
        { icon: 'workflow', activity: { doc: 'runs-signal', itemsField: 'activityItems', itemParam: 'run', defaultParams: { tab: 'runs' }, quietNotify: false } },
        { order: 21, quickEntry: true, badge: { doc: 'runs-signal', countField: 'standaloneRunningCount', toneField: 'tone' } },
      ),
    })

    await act(async () => {
      sendPluginDocEvent(2, 'builtin:workflow', 'runs-signal', {
        rev: 2, runningCount: 0, standaloneRunningCount: 0, tone: 'neutral', updatedAt: Date.now(),
        activityItems: [{ id: 'run-done-1', title: 'Deploy', statusTone: 'done', statusLabel: { en: 'Completed', 'zh-CN': '已完成' } }],
      })
    })

    const appsTrigger = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-apps"]')!
    await waitForCondition(() => appsTrigger.querySelector('.mobile-bottom-nav-dot[data-tone="done"]') !== null)

    await actPointerDown(appsTrigger)
    const wfMenu = await findByRole(host, 'menu')
    assert.ok(getByRole(wfMenu, 'menuitem', { name: 'Workflow Library' }).querySelector('.helmx-status-light[data-tone="done"]') !== null)

    await dismissWithEscape(wfMenu, () => host.querySelector('.mobile-bottom-nav-menu') === null)
    await openDrawer(host)
    const wfRailBtn = getByRole<HTMLButtonElement>(host, 'button', { name: 'Workflow Library', selector: '.activity-rail .rail-quick-btn' })
    assert.ok(wfRailBtn.querySelector('.rail-quick-dot[data-tone="done"]') !== null)
  })
  test('drawer rail restores search, spaces, and the tools menu (preferences popover, shortcuts, changelog) while the bottom nav is hidden', async () => {
    setMobileViewport()
    const host = await mountChat({
      plugins: [makePlugin({ id: 'builtin:workflow', name: 'Workflow', enabled: true, status: 'active' })],
      ui: screenNavPair('builtin:workflow', 'library', 'workflow-library', { en: 'Workflow Library', 'zh-CN': '工作流库' }, { icon: 'workflow' }, { order: 21, quickEntry: true }),
    })
    const drawerAside = (): HTMLElement => host.querySelector<HTMLElement>('aside.helmx-sidebar')!

    // 底栏可见：精简轨道只保留视图目录与固定视图。
    await openDrawer(host)
    assert.ok(drawerAside().querySelector('button[aria-label="Views space"]') !== null && drawerAside().querySelector('.rail-quick-btn[aria-label="Workflow Library"]') !== null)
    assert.ok(drawerAside().querySelector('.rail-search-btn') === null && drawerAside().querySelector('.rail-more-toggle') === null)
    await actClick(drawerAside().querySelector<HTMLElement>('.mobile-sidebar-close')!)
    await waitForCondition(() => host.querySelector('.helmx-shell.sidebar-open') === null)

    // 软键盘弹出隐藏底栏后：抽屉轨道恢复完整入口，搜索 / 三个空间 / 工具菜单都可达。
    await act(async () => { document.documentElement.setAttribute('data-helmx-keyboard-open', 'true') })
    await waitForCondition(() => host.querySelector('[data-testid="mobile-bottom-nav"]') === null && host.querySelector('.mobile-workspace-tab-btn') !== null)
    await openDrawer(host)
    await actPointerDown(drawerAside().querySelector('.rail-more-toggle'))
    const railMenu = await findByRole(document, 'menu')
    assert.deepEqual(queryAllByRole(railMenu, 'menuitem').map((el) => el.textContent?.trim()), ['All shortcuts', 'Preferences', 'Version & updates'])
    await clickMenuItem(getByRole(railMenu, 'menuitem', { name: 'Preferences' }))
    await waitForCondition(() => document.querySelector('.appearance-preferences-popover') !== null && document.querySelector('.rail-tools-menu') === null)
    await actKey(document.querySelector<HTMLElement>('.appearance-preferences-popover')!, 'Escape')
    await waitForCondition(() => document.querySelector('.appearance-preferences-popover') === null && document.activeElement === drawerAside().querySelector('.rail-more-toggle'))

    await checkDrawerTools(host, drawerAside())
    for (const [selector, label] of [['.hub-changelog-modal', 'Version & updates'], ['.palette-modal', null]] as const) {
      const drawer = await openDrawer(host)
      if (label) await openMenuAndClick(drawer.querySelector('.rail-more-toggle'), label)
      else await actClick(drawer.querySelector('.rail-search-btn'))
      await dismissDrawerDialog(host, selector)
    }
  })

  test('short landscape viewport hides the bottom nav: drawer rail tools menu still closes the drawer and returns focus to the hamburger', async () => {
    setMobileViewport(390, 400, true)
    const host = await mountChat({}, '.mobile-nav-toggle')
    await waitForCondition(() => host.querySelector('[data-testid="mobile-bottom-nav"]') === null && host.querySelector('.mobile-workspace-tab-btn') !== null)
    await checkDrawerTools(host, await openDrawer(host))
  })

  test('mobile New inherits the active role in its default environment, and each notice leads back to the environment draft just displaced (three directories)', async () => {
    setMobileViewport()
    const review = (id: number): ReturnType<typeof makeConversation> =>
      makeConversation({ id, title: `Review ${id}`, profileId: id === 1 ? 'assistant' : 'coder', nodeId: 'gpu', cwd: `/srv/review-${id}`, createdAt: id * 1000, updatedAt: id * 1000 })
    const uiState = new UiStateStore({ autoBindUnload: false })
    recordLastCreatedProfile(uiState, 'coder')
    uiState.dispose()
    const host = await mountChat({
      profiles: [{ id: 'assistant', name: 'Assistant' }, { id: 'coder', name: 'Coder' }], conversations: [review(1), review(2), review(3)],
    }, '[data-testid="mobile-nav-new"]')
    const newBtn = () => host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-new"]')!
    const draftKey = (id: number) => standbyDraftKey({ panel: 'primary', profileId: 'coder', nodeId: 'gpu', cwd: `/srv/review-${id}` })
    const defaultKey = standbyDraftKey({ panel: 'primary', profileId: 'coder' })
    const envHash = (id: number) => `#/a/coder?node=gpu&cwd=${encodeURIComponent(`/srv/review-${id}`)}`
    const onDefault = () => window.location.hash === '#/a/coder'
    const standbyHash = (id: number) => window.location.hash.startsWith('#/a/coder') && window.location.hash.includes(encodeURIComponent(`/srv/review-${id}`))
    const toastMentioning = (cwd: string): HTMLElement | null =>
      [...host.querySelectorAll<HTMLElement>('.toast-item')].find((el) => el.textContent?.includes(cwd)) ?? null
    const openConversation = async (id: number) => {
      await actHashChange(`#/c/${id}`)
      await waitForCondition(() => window.location.hash.startsWith(`#/c/${id}`) && host.querySelector('[data-testid="mobile-nav-new"]') !== null)
    }

    await clickAndWait(newBtn(), () => window.location.hash === '#/a/assistant')
    await openConversation(2)
    await clickAndWait(newBtn(), onDefault)
    assert.ok(host.querySelector('input[aria-label="New conversation working directory"]') === null)
    act(() => { updateStandbyDraft(defaultKey, { text: 'draft D' }) })
    // 每次新建都应回到默认环境，提示指向刚被换出的草稿，且能回到它的坐标。
    for (const [id, text, next] of [[1, 'draft A', 2], [2, 'draft B', 3]] as const) {
      await navigateHash(envHash(id), () => standbyHash(id))
      act(() => { updateStandbyDraft(draftKey(id), { text }) })
      await openConversation(next)
      await clickAndWait(newBtn(), () => onDefault() && toastMentioning(`/srv/review-${id}`) !== null)
      assert.equal(getStandbyDraft(draftKey(id)).text, text)
    }
    const latest = toastMentioning('/srv/review-2')!
    assert.ok(latest.textContent?.includes('Unsent draft on the previous standby page') && latest.textContent.includes('coder still has an unsent draft on the standby page for gpu · /srv/review-2'))
    assert.deepEqual([getStandbyDraft(draftKey(1)).text, getStandbyDraft(draftKey(2)).text, getStandbyDraft(draftKey(3)).text, getStandbyDraft(defaultKey).text], ['draft A', 'draft B', '', 'draft D'])
    await clickAndWait(latest.querySelector<HTMLElement>('.toast-custom-action-btn')!, () => standbyHash(2))
    assert.equal(getStandbyDraft(draftKey(2)).text, 'draft B')
  })
})
