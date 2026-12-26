import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { actClick, actEvent, ensureHappyDom, mustQuery, resetHappyDom } from './helpers/dom-harness.js'
import { clickMenuItem, getByRole, openMenuAndClick } from './helpers/dom-interactions.js'
import { makeConversation, makeTestStore } from './helpers/fixtures.js'
import { createViewport } from './helpers/shell-viewport.js'
import { makeDomainCtx } from './helpers/omnibox-context.js'

ensureHappyDom()
const { withStoreRoot } = await import('./helpers/host-store.js')
const { WorkspaceTabBar } = await import('../src/shell/WorkspaceTabBar.js')
const { shellOmniboxModule } = await import('../src/shell/omnibox-contributor.js')
const viewport = createViewport()
afterEach(() => { viewport.restore(); resetHappyDom() })

const conversation = (conversationId: number) => ({ kind: 'conversation' as const, conversationId })

test('moving a background tab to the workbench preserves the active conversation and the collapsed tab', async () => {
  viewport.set(1280)
  const store = makeTestStore({
    localePreference: 'en', primaryTarget: conversation(1), conversations: [makeConversation(1), makeConversation(2)],
  })
  try {
    store.actions.openTarget(conversation(2), { tabMode: 'pinned' })
    store.actions.activateWorkspaceTab('c/1')
    await withStoreRoot(store, <WorkspaceTabBar />, async ({ container }) => {
      const tab = mustQuery(container, '[role="tab"][data-tab-key="c/2"]')
      await actEvent(tab, new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 15, clientY: 15 }))
      await clickMenuItem(getByRole(document, 'menuitem', { name: 'Move to right panel' }))
      assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/1')
      assert.deepEqual(store.getRightTarget(), conversation(2))
      assert.ok(!tab.isConnected)
      await actClick(getByRole(container, 'button', { name: 'Collapse right panel' }))
      assert.equal(store.getRightOpen(), false)
      await actClick(mustQuery(container, '[data-testid="workspace-tab-split-expand-btn"]'))
      assert.deepEqual(store.getRightTarget(), conversation(2))
    }, { tooltip: true })
  } finally { store.dispose() }
})

test('the workbench picker opens a page and Omnibox toggles its lock across main tabs', async () => {
  viewport.set(1280)
  const store = makeTestStore({
    localePreference: 'en', primaryTarget: conversation(1), conversations: [makeConversation(1), makeConversation(2)],
  })
  try {
    await withStoreRoot(store, <WorkspaceTabBar />, async ({ container }) => {
      await openMenuAndClick(mustQuery(container, '[data-testid="workspace-tab-split-picker-btn"]'), 'Tasks overview', { scope: document })
      assert.deepEqual(store.getRightTarget(), { kind: 'overview' })
    }, { tooltip: true })
    const toggle = () => {
      const { rightOpen, rightLocked } = store.getNavSlice()
      const ctx = makeDomainCtx({ rightOpen, rightLocked, toggleRightLocked: store.actions.toggleRightLocked })
      const command = shellOmniboxModule.buildContextCommands!(ctx).find(item => item.id === 'builtin:toggle-right-lock')
      assert.ok(command?.intent.type === 'run')
      command.intent.run()
    }
    toggle()
    store.actions.openTarget(conversation(2), { tabMode: 'pinned' })
    assert.ok(store.getNavSlice().rightLocked)
    assert.deepEqual(store.getRightTarget(), { kind: 'overview' })
    toggle()
    assert.equal(store.getNavSlice().rightLocked, false)
  } finally { store.dispose() }
})
