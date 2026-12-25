import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, useState } from 'react'
import { test, vi } from 'vitest'
import type { PluginUiContribution } from '@helmx/protocol/browser'
import type { RightStageFrame } from '../src/lib/right-stage-model.js'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, flushMicrotasks, mockMatchMedia, mustQuery, waitForCondition } from './helpers/dom-harness.js'
import { clickMenuItem } from './helpers/dom-interactions.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'

ensureHappyDom()
const { withStoreRoot } = await import('./helpers/host-store.js')
const { TaskView } = await import('../src/shell/TaskView.js')
const { PanePicker } = await import('../src/shell/PanePicker.js')
const { PaneActionsContext, isPaneTarget } = await import('../src/shell/pane-actions.js')
const { RightStageShell } = await import('../src/conversation/RightStageShell.js')
const { SplitOpenMenu } = await import('../src/shell/SplitOpenMenu.js')
const { WorkspaceTabBar } = await import('../src/shell/WorkspaceTabBar.js')
const { MobileWorkspaceTabControls } = await import('../src/shell/MobileWorkspaceTabControls.js')
const { isApplePlatform } = await import('../src/shell/shortcuts-model.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')

const conversation = (conversationId: number): RightStageFrame & { kind: 'conversation' } => ({ kind: 'conversation', conversationId })
const workbench: RightStageFrame = { kind: 'workbench', conversationId: 1, tab: 'artifacts' }
const file: RightStageFrame = { kind: 'file', conversationId: 1, path: 'docs/guide.md', startLine: 2 }
const pluginId = 'example:tools'
const terminalUi: PluginUiContribution[] = [{
  pluginId, surface: 'screen', spec: {
    id: 'tasks', label: 'Task monitor', client: { module: 'index.tsx', export: 'Monitor' },
    activity: { doc: 'status', itemsField: 'items', itemParam: 'id' },
  },
}]

const makePaneActions = () => ({
  create: vi.fn(), pick: vi.fn(), float: vi.fn(), add: vi.fn(),
  move: vi.fn(), rename: vi.fn(), join: vi.fn(), selectTabs: vi.fn(),
  canFloat: true,
  groups: [{ id: 'existing', title: 'Morning review' }],
})

const menuItem = (label: string) => {
  const item = [...document.querySelectorAll('[role="menuitem"]')].find((entry) => entry.textContent?.trim() === label)
  assert.ok(item, `Missing menu item: ${label}`)
  return item
}

async function openMenu(trigger: Element) {
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, cancelable: true }))
  })
  await flushMicrotasks()
}

test('picker deduplicates seeded and open targets, labels right-side sources and replaces with one target', async () => {
  const store = makeTestStore({
    localePreference: 'en', primaryTarget: conversation(1),
    conversations: [makeConversation(1, { title: 'Planning' }), makeConversation(2, { title: 'Implementation' })],
    plugins: [makePlugin({ id: pluginId })], uiContributions: terminalUi,
    rightStage: { tabs: [file, workbench], activeKey: 'file:1:docs/guide.md', mru: [] },
  })
  const onConfirm = vi.fn(), onClose = vi.fn()
  const initial = [conversation(1), { ...conversation(1), entryId: 10 }, { kind: 'overview' }] as const
  try {
    await withStoreRoot(store, <PanePicker initial={initial} single={false} onConfirm={onConfirm} onClose={onClose} />, async (mount) => {
      assert.equal(document.querySelectorAll('button[aria-pressed="true"]').length, 1)
      const guide = buttonByText(document, /guide\.md/)
      assert.match(guide.textContent ?? '', /Open right-side tabs/)
      await actClick(guide)
      const search = mustQuery<HTMLInputElement>(document, '[aria-label="Search panes"] input, input[aria-label="Search panes"]')
      await actType(search, 'task monitor')
      await actClick(buttonByText(document, /Task monitor/))
      await actClick(buttonByText(document, 'Confirm selection'))
      assert.deepEqual(onConfirm.mock.calls[0]?.[0], [conversation(1), file, { kind: 'screen', pluginId, screenId: 'tasks' }])

      await mount.rerender(<PanePicker key="replace" initial={[file, workbench]} single onConfirm={onConfirm} onClose={onClose} />)
      await actClick(buttonByText(document, /Artifacts/))
      assert.equal(document.querySelectorAll('button[aria-pressed="true"]').length, 1)
      await actClick(buttonByText(document, 'Replace pane'))
      assert.deepEqual(onConfirm.mock.calls[1]?.[0], [workbench])
      await actClick(buttonByText(document, 'Cancel'))
      assert.equal(onClose.mock.calls.length, 1)
    }, { tooltip: true })
    assert.equal(isPaneTarget({ kind: 'workbench', tab: 'artifacts' }), false)
    assert.equal(isPaneTarget({ kind: 'artifact', artifactId: 'a' }), true)
  } finally { store.dispose() }
})

test('desktop modifier toggles preserve activation and tab menus dispatch group and window actions', async () => {
  const media = mockMatchMedia((query) => query.includes('min-width: 1024px'))
  const store = makeTestStore({
    localePreference: 'en', primaryTarget: conversation(1),
    conversations: [1, 2, 3].map((id) => makeConversation(id, { title: `Chat ${id}` })),
    rightStage: { tabs: [file], activeKey: 'file:1:docs/guide.md', mru: [] }, rightCollapsed: true,
  })
  const actions = makePaneActions()
  try {
    store.actions.openTarget(conversation(2), { tabMode: 'pinned' })
    store.actions.activateWorkspaceTab('c/1')
    await withStoreRoot(store, <PaneActionsContext.Provider value={actions}><WorkspaceTabBar /></PaneActionsContext.Provider>, async ({ container, rerender }) => {
      assert.ok(container.querySelector('[data-testid="workspace-tab-split-expand-btn"]'))
      const tab = (id: number) => mustQuery(container, `button[role="tab"][data-tab-key="c/${id}"]`)
      const mod = isApplePlatform() ? { metaKey: true } : { ctrlKey: true }
      await actClick(tab(2), mod)
      assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/1')
      assert.equal(buttonByText(container, 'Tile').disabled, true)
      await actKey(tab(1), ' ', mod)
      await actClick(buttonByText(container, 'Tile'))
      assert.deepEqual(actions.move.mock.calls, [[['c/1', 'c/2'], 'tiled']])
      await actClick(tab(2), mod)
      await actKey(tab(1), 'Enter', mod)
      await actClick(buttonByText(container, 'Group'))
      assert.deepEqual(actions.move.mock.calls[1], [['c/1', 'c/2'], 'single'])
      await actClick(tab(2), mod)
      await actKey(tab(2), 'Escape')
      assert.ok(!container.querySelector('[data-batch-selected]'))

      const openTabContext = async (target: Element) => {
        await act(async () => { target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 15, clientY: 15 })) })
      }
      await openTabContext(tab(2))
      await clickMenuItem(menuItem('Add to tab group…'))
      assert.deepEqual(actions.join.mock.calls, [[conversation(2), 'c/2']])
      await openTabContext(tab(2))
      const windowActions = [...document.querySelectorAll('[role="menuitem"]')]
        .map((item) => item.textContent?.trim()).filter((label) => label?.startsWith('Open in ') && label.endsWith('window'))
      assert.deepEqual(windowActions, ['Open in floating window'])
      await clickMenuItem(menuItem('Open in floating window'))
      assert.deepEqual(actions.float.mock.calls, [[conversation(2)]])
      await openTabContext(tab(2))
      await clickMenuItem(menuItem('Tile with other tabs…'))
      assert.deepEqual(actions.selectTabs.mock.calls, [[[conversation(2)], 'tiled']])

      await actClick(mustQuery(container, '[data-testid="workspace-tab-split-expand-btn"]'))
      await openTabContext(tab(1))
      assert.ok(!document.body.textContent?.includes('Convert to tiled tab group'))
      await actKey(menuItem('Move to right panel'), 'Escape')
      assert.ok(container.querySelector('[aria-label="Collapse right panel"]'))

      await act(async () => { store.actions.collapseRightStage() })
      assert.ok(container.querySelector('[data-testid="workspace-tab-split-expand-btn"]'))
      const state = store.getWorkspaceTabs()
      await act(async () => {
        store.commitInternal({ workspaceTabs: { ...state, strip: { ...state.strip, tabs: [...state.strip.tabs, { key: 'group:existing', label: 'Morning review' }], activeKey: 'group:existing' } } })
      })
      assert.ok(!container.querySelector('[data-testid="workspace-tab-split-expand-btn"]'))
      const groupTab = mustQuery(container, 'button[role="tab"][data-tab-key="group:existing"]')
      await actClick(groupTab, mod)
      assert.ok(!container.querySelector('[data-batch-selected]'))
      await openTabContext(groupTab)
      assert.ok(![...document.querySelectorAll('[role="menuitem"]')].some((item) => /Move to right panel/.test(item.textContent ?? '')))
      await clickMenuItem(menuItem('Add members…'))
      assert.deepEqual(actions.pick.mock.calls.at(-1), [[], 'existing'])

      await rerender(<WorkspaceTabBar />)
      await openTabContext(tab(1))
      assert.ok(![...document.querySelectorAll('[role="menuitem"]')].some((item) => /Tile multiple tabs/.test(item.textContent ?? '')))
    }, { tooltip: true })
  } finally { store.dispose(); media.restore() }
})

test('narrow task view keeps tab controls and hides split creation', async () => {
  const media = mockMatchMedia((query) => query.includes('max-width'))
  const store = makeTestStore({ localePreference: 'en', primaryTarget: conversation(1), conversations: [makeConversation(1), makeConversation(2)] })
  store.actions.openTarget(conversation(2))
  const actions = makePaneActions()
  function Switcher() {
    const [open, setOpen] = useState(true)
    return <MobileWorkspaceTabControls open={open} onOpenChange={setOpen} inlineDialog><div /></MobileWorkspaceTabControls>
  }
  try {
    await withStoreRoot(store, <PaneActionsContext.Provider value={actions}><Switcher /></PaneActionsContext.Provider>, async () => {
      const taskView = mustQuery<HTMLElement>(document, '.task-view')
      assert.ok(taskView.querySelector('.task-more, .task-float') === null)
      assert.ok(taskView.matches('.helmx-tab-switcher.helmx-mobile-sheet'))
      await openMenu(mustQuery(taskView, '.helmx-tab-switcher-more-btn'))
      const menu = mustQuery(document, '[role="menu"]')
      assert.ok(menu.textContent?.includes('Close others'))
      assert.doesNotMatch(menu.textContent ?? '', /Grid view|Tile multiple tabs|Move to right panel/)
    }, { tooltip: true })
  } finally { store.dispose(); media.restore() }
})

test('canceling a preselected picker returns to the same task view and preserves the active tab', async () => {
  const media = mockMatchMedia(() => false)
  const store = makeTestStore({ localePreference: 'en', primaryTarget: conversation(1), conversations: [makeConversation(1)] })
  const actions = makePaneActions()
  function Switcher() {
    const [open, setOpen] = useState(true)
    return open && <TaskView inline initialScope="open" onClose={() => setOpen(false)} />
  }
  try {
    await withStoreRoot(store, <PaneActionsContext.Provider value={actions}><Switcher /></PaneActionsContext.Provider>, async () => {
      const taskView = mustQuery<HTMLElement>(document, '.task-view')
      const key = store.getWorkspaceTabs().strip.activeKey
      const search = mustQuery<HTMLInputElement>(taskView, '.task-toolbar input')
      await actType(search, 'Topic')
      await openMenu(mustQuery(taskView, '.task-tabs-menu'))
      await clickMenuItem(menuItem('Tile multiple tabs…'))
      await waitForCondition(() => document.querySelectorAll('[role="dialog"]').length === 2)
      await actClick(buttonByText(document, 'Cancel'))
      await waitForCondition(() => document.querySelectorAll('[role="dialog"]').length === 1)
      assert.ok(document.querySelector('.task-view') === taskView)
      assert.equal(search.value, 'Topic')
      assert.equal(store.getWorkspaceTabs().strip.activeKey, key)
      assert.equal(actions.create.mock.calls.length, 0)
    }, { tooltip: true })
  } finally { store.dispose(); media.restore() }
})

test('the opener adds content and the desktop panel menu converts the active pair', async () => {
  const actions = makePaneActions(), onClose = vi.fn()
  const store = makeTestStore({ localePreference: 'en', primaryTarget: conversation(1), conversations: [makeConversation(1)] })
  try {
    await withStoreRoot(store, (
      <PaneActionsContext.Provider value={actions}><SplitOpenMenu triggerLabel="Open menu" /></PaneActionsContext.Provider>
    ), async ({ rerender }) => {
      await openMenu(mustQuery(document, 'button[aria-label="Open menu"]'))
      const menu = mustQuery(document, '[role="menu"]')
      assert.match(menu.textContent ?? '', /Pages/)
      assert.doesNotMatch(menu.textContent ?? '', /Tile|floating|group/i)
      await actKey(menu, 'Escape')
      await act(async () => { store.actions.openFilePreview({ conversationId: 1, path: file.path, startLine: file.startLine, mode: 'pinned' }) })
      await rerender(<PaneActionsContext.Provider value={actions}><RightStageShell inline activeConversationId={1} renderTargetPane={() => null} /></PaneActionsContext.Provider>)
      await openMenu(mustQuery(document, '.right-stage-tab-bar .helmx-tab-strip-menu-btn'))
      await clickMenuItem(menuItem('Convert to a tiled tab group'))
      assert.deepEqual(actions.create.mock.calls, [[[conversation(1), file]]])

      await rerender(<PaneActionsContext.Provider value={actions}><OmniboxModal initialScope="commands" onClose={onClose} /></PaneActionsContext.Provider>)
      const search = mustQuery<HTMLInputElement>(document, '.palette-search-box input')
      await actType(search, 'choose panes to tile')
      await actKey(search, 'Enter')
      assert.deepEqual(actions.pick.mock.calls, [[[conversation(1)]]])
      assert.equal(onClose.mock.calls.length, 1)
    }, { tooltip: true })
  } finally { store.dispose() }
})

test('activity tiling snapshots runnable entries independently of search and preserves separate plugin tasks', async () => {
  const actions = makePaneActions(), onClose = vi.fn()
  const store = makeTestStore({
    localePreference: 'en', primaryTarget: conversation(1),
    conversations: [
      makeConversation(1, { title: 'Current chat' }),
      makeConversation(2, { title: 'Building', status: 'working' }),
      makeConversation(3, { title: 'Completed', status: 'done', unread: true }),
    ],
    plugins: [makePlugin({ id: pluginId })], uiContributions: terminalUi,
    pluginDocs: { [`${pluginId}/status`]: { items: [
      { id: 'terminal-a', title: 'Terminal A', statusTone: 'working' },
      { id: 'terminal-b', title: 'Terminal B', statusTone: 'working' },
    ] } },
  })
  try {
    await withStoreRoot(store, <PaneActionsContext.Provider value={actions}><OmniboxModal initialScope="activity" onClose={onClose} /></PaneActionsContext.Provider>, async () => {
      const input = mustQuery<HTMLInputElement>(document, '.palette-search-box input')
      await actType(input, 'Building')
      assert.ok(!document.querySelector('[data-omnibox-id*="terminal-a"]'))
      const tile = mustQuery(document, 'button[aria-label="Tile active tasks"]')
      await actClick(tile)
      assert.equal(onClose.mock.calls.length, 1)
      const targets = actions.create.mock.calls[0]?.[0] as RightStageFrame[]
      assert.deepEqual(targets.filter((target) => target.kind === 'conversation'), [conversation(2)])
      assert.deepEqual(targets.flatMap((target) => target.kind === 'screen' ? [target.params?.id] : []).sort(), ['terminal-a', 'terminal-b'])
    }, { tooltip: true })
  } finally { store.dispose() }
})
