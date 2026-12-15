import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { act } from 'react'
import type { PluginUiContribution } from '@helmx/protocol'
import { clearComposerDirty, setComposerDirty } from '../src/conversation/composer-dirty.js'
import { captureFocusModeSnapshot, enterFocusModePatch, exitFocusModePatch } from '../src/shell/focus-mode-model.js'
import { formatAltShiftShortcut, isAltShiftFocusModeKey } from '../src/shell/shortcuts-model.js'
import { actClick, flushMacrotask, waitForCondition } from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import { createShortcutsAppHarness, dispatchWindowKey, makeShortcutConversation } from './helpers/shortcuts-harness.js'
import { makeTestStore } from './helpers/store.js'

const { App } = await import('../src/App.js')
const harness = createShortcutsAppHarness(undefined, App)
const OVERVIEW_RIGHT = { activeKey: 'overview', tabs: [{ kind: 'overview' as const }], mru: ['overview'] }

afterEach(() => {
  clearComposerDirty('primary-draft')
  harness.cleanup()
})

describe('focus-mode & host layout controls', () => {
  test('pure focus-mode-model, shortcut matcher, and store Focus Mode / swap / per-tab isolation invariants', () => {
    const snap = captureFocusModeSnapshot({ sidebarCollapsed: false, rightCollapsed: false, rightMaximized: false, focusedPanel: 'split' })
    assert.deepEqual(snap, { sidebarCollapsed: false, rightCollapsed: false, rightMaximized: false, focusedPanel: 'split' })
    const entered = enterFocusModePatch({ focusMode: false, focusModeSnapshot: null, sidebarCollapsed: false, rightStage: OVERVIEW_RIGHT, rightCollapsed: false, rightMaximized: false, focusedPanel: 'split' })!
    assert.ok(entered.focusMode && entered.rightCollapsed && entered.focusedPanel === 'primary')
    const restored = exitFocusModePatch({ focusMode: true, focusModeSnapshot: snap, sidebarCollapsed: true, rightStage: OVERVIEW_RIGHT, rightCollapsed: true, rightMaximized: false, focusedPanel: 'primary' })!
    assert.ok(!restored.focusMode && restored.focusModeSnapshot === null && !restored.sidebarCollapsed && !restored.rightCollapsed && !restored.rightMaximized && restored.focusedPanel === 'split')

    assert.ok(isAltShiftFocusModeKey({ key: 'f', code: 'KeyF', altKey: true, shiftKey: true }) && !isAltShiftFocusModeKey({ key: 'F', code: 'KeyF', altKey: true, shiftKey: true, ctrlKey: true }) && formatAltShiftShortcut('F').includes('F'))

    const s1 = makeTestStore({ authenticated: true, conversations: [makeConversation({ id: 1, title: 'Topic 1' })], primaryTarget: { kind: 'conversation', conversationId: 1 }, sidebarCollapsed: true, rightStage: OVERVIEW_RIGHT, rightCollapsed: true })
    s1.actions.toggleFocusMode()
    assert.ok(s1.getFocusMode() && !s1.getRightOpen() && s1.getRightStage().tabs.length === 1)
    s1.actions.toggleFocusMode()
    assert.ok(!s1.getFocusMode() && s1.getSnapshot().sidebarCollapsed)
    s1.actions.setFocusMode(true); s1.actions.toggleSidebarCollapsed()
    assert.ok(!s1.getFocusMode() && !s1.getSnapshot().sidebarCollapsed)
    s1.actions.expandRightStage(); s1.actions.setFocusMode(true)
    assert.ok(s1.getFocusMode() && !s1.getRightOpen())
    s1.actions.expandRightStage()
    assert.ok(!s1.getFocusMode() && s1.getRightOpen())

    const ui: PluginUiContribution[] = [
      { pluginId: 'notes', surface: 'screen', spec: { id: 'index', label: 'Notes' } } as unknown as PluginUiContribution,
      { pluginId: 'notes', surface: 'sidebar.item', spec: { id: 'notes', label: 'Notes', target: 'screen:notes/index' } } as unknown as PluginUiContribution,
    ]
    const s2 = makeTestStore({
      authenticated: true, conversations: [makeConversation({ id: 1, title: 'Chat 1' }), makeConversation({ id: 2, title: 'Chat 2' })],
      plugins: [makePlugin({ id: 'notes', name: 'Notes', enabled: true, status: 'active' })], uiContributions: ui,
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightStage: { activeKey: 'screen:notes/index', tabs: [{ kind: 'screen', pluginId: 'notes', screenId: 'index' }], mru: ['screen:notes/index'] }, rightCollapsed: false,
    })
    setComposerDirty('primary-draft', { hasDraftText: true, editingEntry: false, hasAttachments: false, busy: false }, 1)
    s2.actions.swapPrimaryAndRightTarget()
    assert.ok(s2.getPrimaryTarget().kind === 'conversation' && s2.getNotices().length > 0)
    clearComposerDirty('primary-draft')
    s2.actions.swapPrimaryAndRightTarget()
    assert.deepEqual(s2.getPrimaryTarget(), { kind: 'screen', pluginId: 'notes', screenId: 'index' })
    const rightFrame = s2.getRightStage().tabs[0]!
    assert.ok(rightFrame.kind === 'conversation' && rightFrame.conversationId === 1)

    const s3 = makeTestStore({
      authenticated: true, conversations: [1, 2, 3].map((id) => makeConversation({ id, title: `Chat ${id}` })),
      primaryTarget: { kind: 'conversation', conversationId: 1 }, rightStage: OVERVIEW_RIGHT, rightCollapsed: false, rightMaximized: true, focusedPanel: 'split',
    })
    s3.actions.setFocusMode(true)
    assert.ok(s3.getFocusMode() && !s3.getRightOpen() && !s3.getRightMaximized())
    s3.actions.setFocusMode(false)
    assert.ok(s3.getRightOpen() && s3.getRightMaximized() && s3.getFocusedPanel() === 'split')

    s3.actions.setFocusMode(true)
    s3.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    assert.ok(s3.getFocusMode() && s3.getRightStage().tabs.length === 0)
    s3.actions.setFocusMode(false)
    assert.ok(!s3.getFocusMode() && !s3.getRightOpen() && !s3.getRightMaximized() && s3.getRightStage().tabs.length === 0)

    s3.actions.openTarget({ kind: 'conversation', conversationId: 1 })
    assert.ok(s3.getRightOpen() && s3.getRightMaximized() && s3.getRightStage().tabs.length === 1)
    s3.actions.setFocusMode(true); s3.actions.closeRightTab('overview'); s3.actions.setFocusMode(false)
    assert.ok(!s3.getRightOpen() && !s3.getRightMaximized() && s3.getFocusedPanel() === 'primary')
  })

  test('App end-to-end: button & mouse click Focus Mode, Esc guard, F6 region ping, Alt+Shift+F, and focus restoration', async () => {
    await harness.mountApp('#/c/1?right=overview', () => harness.getHost()?.querySelector('[data-testid="workspace-tab-focus-btn"]') !== null && harness.getHost()?.querySelector('.helmx-right-pane:not([hidden])') !== null, {
      profiles: [{ id: 'assistant', name: 'Assistant' }],
      conversations: [makeShortcutConversation(1, { title: 'Topic 1' }), makeShortcutConversation(2, { title: 'Topic 2' })],
    })
    const host = harness.getHost()!
    assert.ok(host.querySelector('.activity-rail-footer .sidebar-appearance-toggle') !== null && document.documentElement.hasAttribute('data-density') && document.documentElement.hasAttribute('data-font-size'))

    const focusBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-tab-focus-btn"]')!
    await act(async () => { focusBtn.focus() })
    await actClick(focusBtn)
    await waitForCondition(() => host.querySelector('.helmx-shell.is-focus-mode') !== null)

    const shell = host.querySelector('.helmx-shell')!
    const sidebar = host.querySelector<HTMLElement>('aside.helmx-sidebar')!
    const primaryPane = host.querySelector<HTMLElement>('.helmx-primary-pane')!
    assert.ok(shell.classList.contains('is-focus-mode') && sidebar.getAttribute('aria-hidden') === 'true' && sidebar.hasAttribute('inert'))
    assert.ok(host.querySelector('.helmx-right-pane:not([hidden])') === null && host.querySelector('[data-testid="focus-mode-exit-btn"]') !== null && host.querySelector('.workspace-tab-bar') === null && primaryPane.contains(document.activeElement))

    const composerTa = primaryPane.querySelector<HTMLTextAreaElement>('textarea.composer-textarea')
    if (composerTa !== null) {
      composerTa.focus()
      assert.ok(!dispatchWindowKey({ key: 'Escape' }, composerTa).defaultPrevented && shell.classList.contains('is-focus-mode'))
    }

    primaryPane.focus()
    assert.equal(dispatchWindowKey({ key: 'Escape' }, primaryPane).defaultPrevented, true)
    await waitForCondition(() => !host.querySelector('.helmx-shell')!.classList.contains('is-focus-mode'))
    assert.ok(host.querySelector('.helmx-right-pane:not([hidden])') !== null && document.activeElement === host.querySelector('[data-testid="workspace-tab-focus-btn"]'))

    // F6 region ping + Alt+Shift+F
    const rightPane = host.querySelector<HTMLElement>('.helmx-right-pane')!
    primaryPane.focus()
    assert.equal(dispatchWindowKey({ key: 'F6', code: 'F6' }, primaryPane).defaultPrevented, true)
    await flushMacrotask()
    assert.ok(rightPane.getAttribute('data-helmx-region-ping') === 'true' && primaryPane.getAttribute('data-helmx-region-ping') === null)
    assert.equal(dispatchWindowKey({ key: 'F6', code: 'F6' }, rightPane).defaultPrevented, true)
    await flushMacrotask()
    assert.ok(sidebar.getAttribute('data-helmx-region-ping') === 'true' && rightPane.getAttribute('data-helmx-region-ping') === null)

    assert.equal(dispatchWindowKey({ key: 'F', code: 'KeyF', altKey: true, shiftKey: true }).defaultPrevented, true)
    await waitForCondition(() => host.querySelector('.helmx-shell.is-focus-mode') !== null)
    assert.equal(dispatchWindowKey({ key: 'F', code: 'KeyF', altKey: true, shiftKey: true }).defaultPrevented, true)
    await waitForCondition(() => host.querySelector('.helmx-shell.is-focus-mode') === null)
  })

  test('App end-to-end: mouse click on workspace-tab-focus-btn and focus-mode-exit-btn restores trigger focus without stealing', async () => {
    await harness.mountApp('#/c/1?right=overview', () => harness.getHost()?.querySelector('[data-testid="workspace-tab-focus-btn"]') !== null && harness.getHost()?.querySelector('.helmx-right-pane:not([hidden])') !== null, {
      profiles: [{ id: 'assistant', name: 'Assistant' }],
      conversations: [makeShortcutConversation(1, { title: 'Topic 1' })],
    })
    const host = harness.getHost()!
    const focusBtn = host.querySelector<HTMLButtonElement>('[data-testid="workspace-tab-focus-btn"]')!
    await act(async () => { focusBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
    await actClick(focusBtn)
    await waitForCondition(() => host.querySelector('.helmx-shell.is-focus-mode') !== null)
    await actClick(host.querySelector<HTMLButtonElement>('[data-testid="focus-mode-exit-btn"]')!)
    await waitForCondition(() => host.querySelector('.helmx-shell.is-focus-mode') === null)
    assert.ok(document.activeElement === host.querySelector('[data-testid="workspace-tab-focus-btn"]'))
  })
})
