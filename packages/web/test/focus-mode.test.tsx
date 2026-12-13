import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { act } from 'react'
import type { PluginUiContribution } from '@helmx/protocol'
import { clearComposerDirty, setComposerDirty } from '../src/conversation/composer-dirty.js'
import { groupUiContributions } from '../src/lib/types.js'
import {
  captureFocusModeSnapshot,
  enterFocusModePatch,
  exitFocusModePatch,
} from '../src/shell/focus-mode-model.js'
import { formatAltShiftShortcut, isAltShiftFocusModeKey } from '../src/shell/shortcuts-model.js'
import { actClick, flushMacrotask, waitForCondition } from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import {
  createShortcutsAppHarness,
  dispatchWindowKey,
  makeShortcutConversation,
} from './helpers/shortcuts-harness.js'
import { makeTestStore } from './helpers/store.js'

const { App } = await import('../src/App.js')
const harness = createShortcutsAppHarness(undefined, App)

afterEach(() => {
  clearComposerDirty('primary-draft')
  harness.cleanup()
})

describe('focus-mode & host layout controls', () => {
  test('pure focus-mode-model captures and restores exact layout snapshot', () => {
    const snapshot = captureFocusModeSnapshot({
      sidebarCollapsed: false,
      rightCollapsed: false,
      rightMaximized: false,
      focusedPanel: 'split',
    })
    assert.deepEqual(snapshot, {
      sidebarCollapsed: false,
      rightCollapsed: false,
      rightMaximized: false,
      focusedPanel: 'split',
    })

    const entered = enterFocusModePatch({
      focusMode: false,
      focusModeSnapshot: null,
      sidebarCollapsed: false,
      rightStage: {
        activeKey: 'overview',
        tabs: [{ kind: 'overview' }],
        mru: ['overview'],
      },
      rightCollapsed: false,
      rightMaximized: false,
      focusedPanel: 'split',
    })
    assert.ok(entered !== null)
    assert.equal(entered.focusMode, true)
    assert.equal(entered.rightCollapsed, true)
    assert.equal(entered.focusedPanel, 'primary')

    const restored = exitFocusModePatch({
      focusMode: true,
      focusModeSnapshot: snapshot,
      sidebarCollapsed: true,
      rightStage: {
        activeKey: 'overview',
        tabs: [{ kind: 'overview' }],
        mru: ['overview'],
      },
      rightCollapsed: true,
      rightMaximized: false,
      focusedPanel: 'primary',
    })
    assert.ok(restored !== null)
    assert.equal(restored.focusMode, false)
    assert.equal(restored.focusModeSnapshot, null)
    assert.equal(restored.sidebarCollapsed, false)
    assert.equal(restored.rightCollapsed, false)
    assert.equal(restored.rightMaximized, false)
    assert.equal(restored.focusedPanel, 'split')
  })

  test('isAltShiftFocusModeKey matches Alt+Shift+F and formatAltShiftShortcut produces platform hint', () => {
    assert.equal(isAltShiftFocusModeKey({ key: 'f', code: 'KeyF', altKey: true, shiftKey: true }), true)
    assert.equal(isAltShiftFocusModeKey({ key: 'F', code: 'KeyF', altKey: true, shiftKey: true, ctrlKey: true }), false)
    assert.ok(formatAltShiftShortcut('F').includes('F'))
  })

  test('store toggles Focus Mode losslessly, preserves collapsed sidebar, and auto-exits when sidebar expands or right stage opens', () => {
    const store = makeTestStore({
      authenticated: true,
      conversations: [makeConversation({ id: 1, title: 'Topic 1' })],
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      sidebarCollapsed: true,
      rightStage: {
        activeKey: 'overview',
        tabs: [{ kind: 'overview' }],
        mru: ['overview'],
      },
      rightCollapsed: true,
    })

    store.actions.toggleFocusMode()
    assert.equal(store.getFocusMode(), true)
    assert.equal(store.getRightOpen(), false)
    assert.equal(store.getRightStage().tabs.length, 1)

    // Exiting preserves previously collapsed sidebar
    store.actions.toggleFocusMode()
    assert.equal(store.getFocusMode(), false)
    assert.equal(store.getSnapshot().sidebarCollapsed, true)

    // Re-enter then explicitly expand sidebar -> Focus Mode auto-exits without snapping back
    store.actions.setFocusMode(true)
    assert.equal(store.getFocusMode(), true)
    store.actions.toggleSidebarCollapsed()
    assert.equal(store.getFocusMode(), false)
    assert.equal(store.getSnapshot().sidebarCollapsed, false)

    // Re-enter while right is expanded -> expanding right stage later exits Focus Mode
    store.actions.expandRightStage()
    assert.equal(store.getRightOpen(), true)
    store.actions.setFocusMode(true)
    assert.equal(store.getFocusMode(), true)
    assert.equal(store.getRightOpen(), false)
    store.actions.expandRightStage()
    assert.equal(store.getFocusMode(), false)
    assert.equal(store.getRightOpen(), true)
  })

  test('App end-to-end: enters focus mode from WorkspaceTabBar button, preserves right tabs, exits via Escape when not typing, and restores prior focus & layout', async () => {
    await harness.mountApp(
      '#/c/1?right=overview',
      () =>
        harness.getHost()?.querySelector('[data-testid="workspace-tab-focus-btn"]') !== null &&
        harness.getHost()?.querySelector('.helmx-right-pane:not([hidden])') !== null,
      {
        profiles: [{ id: 'assistant', name: 'Assistant' }],
        conversations: [makeShortcutConversation(1, { title: 'Topic 1' }), makeShortcutConversation(2, { title: 'Topic 2' })],
      },
    )

    const host = harness.getHost()!
    assert.ok(host.querySelector('.activity-rail-footer .sidebar-appearance-toggle') !== null)
    assert.ok(document.documentElement.hasAttribute('data-density'))
    assert.ok(document.documentElement.hasAttribute('data-font-size'))
    const focusBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-tab-focus-btn"]')!
    assert.ok(focusBtn !== null)
    await act(async () => {
      focusBtn.focus()
    })
    assert.ok(document.activeElement === focusBtn)

    await actClick(focusBtn)
    await waitForCondition(() => host.querySelector('.helmx-shell.is-focus-mode') !== null)

    const shell = host.querySelector('.helmx-shell')!
    const sidebar = host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    const exitBtn = host.querySelector<HTMLButtonElement>('[data-testid="focus-mode-exit-btn"]')!
    assert.ok(shell.classList.contains('is-focus-mode'))
    assert.equal(sidebar.getAttribute('aria-hidden'), 'true')
    assert.ok(sidebar.hasAttribute('inert'))
    assert.ok(host.querySelector('.helmx-right-pane:not([hidden])') === null)
    assert.ok(exitBtn !== null)
    assert.ok(host.querySelector('.workspace-tab-bar') === null)

    // Focus moved into primary pane away from hidden chrome
    const primaryPane = host.querySelector<HTMLElement>('.helmx-primary-pane')!
    assert.ok(primaryPane.contains(document.activeElement))

    // Esc while focused inside editable composer does NOT exit focus mode unexpectedly
    const composerTa = primaryPane.querySelector<HTMLTextAreaElement>('textarea.composer-textarea')
    if (composerTa !== null) {
      composerTa.focus()
      const blockedEsc = dispatchWindowKey({ key: 'Escape' }, composerTa)
      assert.equal(blockedEsc.defaultPrevented, false)
      assert.ok(shell.classList.contains('is-focus-mode'))
    }

    // Moving focus to non-editable region and pressing Escape exits focus mode & restores layout + trigger focus
    primaryPane.focus()
    const esc = dispatchWindowKey({ key: 'Escape' }, primaryPane)
    assert.equal(esc.defaultPrevented, true)
    await waitForCondition(() => !host.querySelector('.helmx-shell')!.classList.contains('is-focus-mode'))

    assert.ok(host.querySelector('.helmx-right-pane:not([hidden])') !== null)
    const remountedFocusBtn = host.querySelector('[data-testid="workspace-tab-focus-btn"]')
    assert.ok(
      document.activeElement === remountedFocusBtn,
      `expected focus restored to workspace-tab-focus-btn, got ${document.activeElement?.tagName ?? 'null'}.${document.activeElement?.className ?? ''}`,
    )
  })

  test('F6 cycles regions and sets visual data-helmx-region-ping highlight on the active region', async () => {
    await harness.mountApp(
      '#/c/1?right=overview',
      () => harness.getHost()?.querySelector('.helmx-right-pane:not([hidden])') !== null,
      {
        profiles: [{ id: 'assistant', name: 'Assistant' }],
        conversations: [makeShortcutConversation(1, { title: 'Topic 1' })],
      },
    )

    const host = harness.getHost()!
    const primaryPane = host.querySelector<HTMLElement>('.helmx-primary-pane')!
    const rightPane = host.querySelector<HTMLElement>('.helmx-right-pane')!
    const sidebar = host.querySelector<HTMLElement>('aside.helmx-sidebar')!

    primaryPane.focus()
    assert.equal(dispatchWindowKey({ key: 'F6', code: 'F6' }, primaryPane).defaultPrevented, true)
    await flushMacrotask()
    assert.equal(rightPane.getAttribute('data-helmx-region-ping'), 'true')
    assert.equal(primaryPane.getAttribute('data-helmx-region-ping'), null)

    assert.equal(dispatchWindowKey({ key: 'F6', code: 'F6' }, rightPane).defaultPrevented, true)
    await flushMacrotask()
    assert.equal(sidebar.getAttribute('data-helmx-region-ping'), 'true')
    assert.equal(rightPane.getAttribute('data-helmx-region-ping'), null)

    // Alt+Shift+F also toggles focus mode in mounted App
    assert.equal(dispatchWindowKey({ key: 'F', code: 'KeyF', altKey: true, shiftKey: true }).defaultPrevented, true)
    await waitForCondition(() => host.querySelector('.helmx-shell.is-focus-mode') !== null)
    assert.equal(dispatchWindowKey({ key: 'F', code: 'KeyF', altKey: true, shiftKey: true }).defaultPrevented, true)
    await waitForCondition(() => host.querySelector('.helmx-shell.is-focus-mode') === null)
  })

  test('swapPrimaryAndRightTarget swaps non-conversation right frame cleanly and blocks dirty primary tab', () => {
    const ui: PluginUiContribution[] = [
      {
        pluginId: 'notes',
        surface: 'screen',
        spec: { id: 'index', title: 'Notes' },
      } as unknown as PluginUiContribution,
      {
        pluginId: 'notes',
        surface: 'sidebar.item',
        spec: { id: 'notes', label: 'Notes', target: 'screen:notes/index' },
      } as unknown as PluginUiContribution,
    ]
    const store = makeTestStore({
      authenticated: true,
      conversations: [makeConversation({ id: 1, title: 'Chat 1' }), makeConversation({ id: 2, title: 'Chat 2' })],
      plugins: [makePlugin({ id: 'notes', name: 'Notes', enabled: true, status: 'active' })],
      uiContributions: ui,
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightStage: {
        activeKey: 'screen:notes/index',
        tabs: [{ kind: 'screen', pluginId: 'notes', screenId: 'index' }],
        mru: ['screen:notes/index'],
      },
      rightCollapsed: false,
    })

    // Dirty primary tab prevents swap and notifies user honestly
    setComposerDirty('primary-draft', { hasDraftText: true, editingEntry: false, hasAttachments: false, busy: false }, 1)
    store.actions.swapPrimaryAndRightTarget()
    assert.equal(store.getPrimaryTarget().kind, 'conversation')
    assert.ok(store.getNotices().length > 0)

    clearComposerDirty('primary-draft')
    store.actions.swapPrimaryAndRightTarget()
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'screen', pluginId: 'notes', screenId: 'index' })
    const rightFrame = store.getRightStage().tabs[0]!
    assert.equal(rightFrame.kind, 'conversation')
    if (rightFrame.kind === 'conversation') {
      assert.equal(rightFrame.conversationId, 1)
    }
  })

  test('switching primary tab during Focus Mode isolates per-tab layouts, preserves rightMaximized & closed-right states', () => {
    const store = makeTestStore({
      authenticated: true,
      conversations: [
        makeConversation({ id: 1, title: 'Chat 1' }),
        makeConversation({ id: 2, title: 'Chat 2' }),
        makeConversation({ id: 3, title: 'Chat 3' }),
      ],
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightStage: {
        activeKey: 'overview',
        tabs: [{ kind: 'overview' }],
        mru: ['overview'],
      },
      rightCollapsed: false,
      rightMaximized: true,
      focusedPanel: 'split',
    })

    // 1. Entering Focus Mode from maximized right stage restores rightMaximized + split focus when exited on same tab
    store.actions.setFocusMode(true)
    assert.equal(store.getFocusMode(), true)
    assert.equal(store.getRightOpen(), false)
    assert.equal(store.getRightMaximized(), false)
    store.actions.setFocusMode(false)
    assert.equal(store.getRightOpen(), true)
    assert.equal(store.getRightMaximized(), true)
    assert.equal(store.getFocusedPanel(), 'split')

    // 2. Switching to Tab 2 (empty right stage) while in Focus Mode must NOT leak Tab 1's layout onto Tab 2 upon exit
    store.actions.setFocusMode(true)
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    assert.equal(store.getFocusMode(), true)
    assert.equal(store.getRightStage().tabs.length, 0)
    store.actions.setFocusMode(false)
    assert.equal(store.getFocusMode(), false)
    assert.equal(store.getRightOpen(), false)
    assert.equal(store.getRightMaximized(), false)
    assert.equal(store.getRightStage().tabs.length, 0)

    // Switching back to Tab 1 still recovers Tab 1's open & maximized overview right stage
    store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
    assert.equal(store.getRightOpen(), true)
    assert.equal(store.getRightMaximized(), true)
    assert.equal(store.getRightStage().tabs.length, 1)

    // 3. Closing all right tabs while in Focus Mode prevents empty stage from reopening on exit
    store.actions.setFocusMode(true)
    store.actions.closeRightTab('overview')
    assert.equal(store.getRightStage().tabs.length, 0)
    store.actions.setFocusMode(false)
    assert.equal(store.getRightOpen(), false)
    assert.equal(store.getRightMaximized(), false)
    assert.equal(store.getFocusedPanel(), 'primary')
  })

  test('App end-to-end: mouse click on workspace-tab-focus-btn and focus-mode-exit-btn restores trigger focus without stealing', async () => {
    await harness.mountApp(
      '#/c/1?right=overview',
      () =>
        harness.getHost()?.querySelector('[data-testid="workspace-tab-focus-btn"]') !== null &&
        harness.getHost()?.querySelector('.helmx-right-pane:not([hidden])') !== null,
      {
        profiles: [{ id: 'assistant', name: 'Assistant' }],
        conversations: [makeShortcutConversation(1, { title: 'Topic 1' })],
      },
    )

    const host = harness.getHost()!
    const focusBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-tab-focus-btn"]')!
    // Mouse pointerdown capture without prior .focus()
    await act(async () => {
      focusBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await actClick(focusBtn)
    await waitForCondition(() => host.querySelector('.helmx-shell.is-focus-mode') !== null)

    const exitBtn = host.querySelector<HTMLButtonElement>('[data-testid="focus-mode-exit-btn"]')!
    await actClick(exitBtn)
    await waitForCondition(() => host.querySelector('.helmx-shell.is-focus-mode') === null)
    const remountedFocusBtn = host.querySelector('[data-testid="workspace-tab-focus-btn"]')
    assert.ok(document.activeElement === remountedFocusBtn)
  })
})
