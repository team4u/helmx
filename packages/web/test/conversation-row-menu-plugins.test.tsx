import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { collaboration, loadCollaborationClient, trackingSession, trackingTransitions } from './collaboration-fixture.js'
import { fileURLToPath } from 'node:url'
import { act } from 'react'
import { afterEach, beforeAll, test } from 'vitest'
import { CONVERSATION_HEADER_SLOT } from '@helmx/protocol/browser'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { ConversationOverview } from '../src/overview/ConversationOverview.js'
import { useHelmxStore } from '../src/lib/store-context.js'
import { ScreenSidebarSlotProvider } from '../src/shell/ScreenSidebarSlotProvider.js'
import { SidebarConversationBrowser, SidebarScopeTabs } from '../src/shell/SidebarConversationGroups.js'
import { useSidebarNavigation } from '../src/shell/use-sidebar-navigation.js'
import { actClick, actEvent, actKey, buttonByText, mockMatchMedia, mustQuery, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { actPointerDown, clickMenuItem, getByRole, queryByRole } from './helpers/dom-interactions.js'
import { deferred, makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'
import { importCompiledPluginClient } from './helpers/plugin-namespace.js'

const projects = 'builtin:projects'
const directory = { revision: 1, groups: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }], byConversation: { 1: 'a', 2: 'a' } }
const contributions = [
  [projects, 'composer.tsx', 'ProjectHeader'], [collaboration, 'tracking.tsx', 'TrackingHeader'], ['test:titles', 'title.tsx', 'Title'],
] as const
let projectClient: Record<string, unknown>, trackingClient: Record<string, unknown>
beforeAll(async () => {
  trackingClient = await loadCollaborationClient('tracking.tsx')
  projectClient = await importCompiledPluginClient(projects, fileURLToPath(new URL('../../plugins/src/projects/client', import.meta.url)), 'composer.tsx')
})
afterEach(() => { resetPluginClientCache(); resetHappyDom() })

function SidebarRows() {
  const store = useHelmxStore()
  const navigation = useSidebarNavigation(store.primaryTarget)
  const props = { store, navigation, background: new Map(), viewedConversationIds: new Set<number>() }
  return <>{!!navigation.directories.length && <SidebarScopeTabs {...props} />}<SidebarConversationBrowser {...props} /></>
}

function setup(pending?: Promise<void>) {
  const calls: unknown[] = [], targets: unknown[] = [], refreshed: string[] = []
  const { listeners, update, actions } = trackingSession()
  let titleRenders = 0, navigations = 0
  seedPluginClientModule(projects, 'composer.tsx', projectClient)
  seedPluginClientModule(collaboration, 'tracking.tsx', trackingClient)
  seedPluginClientModule('test:titles', 'title.tsx', { Title: () => { titleRenders++; return null } })
  const store = makeTestStore({
    conversations: [makeConversation(1), makeConversation(2), makeConversation(3), makeConversation(4, { parentConversationId: 2, status: 'blocked' })],
    primaryTarget: { kind: 'conversation', conversationId: 1 },
    plugins: contributions.map(([id, module]) => makePlugin({ id, clientHashes: { [module]: 'seeded' } })),
    uiContributions: contributions.map(([pluginId, module, name]) => ({ pluginId, surface: 'plugin.slot', spec: {
      id: 'header', target: CONVERSATION_HEADER_SLOT, scope: { topLevelOnly: true }, client: { module, export: name },
    } })),
    pluginDocs: { [`${projects}/directory`]: directory, [`${collaboration}/revision`]: { revision: 1 } },
    actionOverrides: {
      ...actions,
      retryPluginDoc: async (plugin, name) => refreshed.push(`${plugin}/${name}`),
      openTarget: (target, options) => { targets.push([target, options]) },
      invokePluginAction: async (plugin, action, input, id) => {
        calls.push([plugin, action, input, id])
        if (action === 'work') return { total: 0, items: [], unavailable: [] }
        await pending
        return input
      },
    },
  })
  const disable = (id: string) => act(async () => store.updateLive(s => ({ ...s, plugins: s.plugins.filter(p => p.id !== id),
    uiContributions: s.uiContributions.filter(c => c.pluginId !== id) })))
  const view = <ScreenSidebarSlotProvider closeMobileSidebar={() => { navigations++ }}><SidebarRows /></ScreenSidebarSlotProvider>
  return { store, view, calls, targets, refreshed, listeners, update, disable, titleRenders: () => titleRenders, navigations: () => navigations }
}
const row = (id: number) => mustQuery<HTMLElement>(document.body, `.nav-item[data-conversation-id="${id}"]`)
const more = (id: number) => mustQuery<HTMLButtonElement>(row(id), 'button[aria-haspopup="menu"]')
const item = (name: string) => queryByRole(document.body, 'menuitem', { name, exact: true })
const choose = (name: string) => clickMenuItem(getByRole(document.body, 'menuitem', { name, exact: true }))
const rightClick = (el: HTMLElement) => actEvent(el, new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 80, clientY: 50 }))

test('sidebar root menus share scoped actions, keep host items, skip header-only clients and unsubscribe on dismissal or disable', async () => {
  const h = setup()
  await withStoreRoot(h.store, h.view, async ({ host }) => {
    assert.equal(h.listeners.size, 0)
    assert.ok(!host.querySelector('[data-plugin-id]'))
    await rightClick(mustQuery(host, '.sidebar-overview-descendant'))
    assert.ok(!item('Work history') && !item('Link to project'))
    assert.equal(h.listeners.size, 0)
    await clickMenuItem(getByRole(document.body, 'menuitem', { name: 'Open in workbench' }))
    await actPointerDown(more(2))
    assert.deepEqual([...h.listeners.values()], [2])
    for (const label of ['Pin conversation', 'Rename', 'Archive conversation', 'Delete conversation', 'Work history', 'Remove from project']) assert.ok(item(label), label)
    assert.ok(item('Loading follow-up…')?.hasAttribute('data-disabled'))
    for (const [value, label] of trackingTransitions) {
      await h.update(value)
      await choose(label)
      assert.equal(h.listeners.size, 0)
      assert.ok(!host.querySelector('[data-plugin-id]'))
      await rightClick(row(2))
    }
    assert.deepEqual(h.calls, ['open', 'resolved', 'open', null].map(tracking => [collaboration, 'track', { conversationId: 2, tracking }, 2]))
    await h.disable(projects)
    assert.ok(!item('Remove from project') && item('Work history'))
    await h.disable(collaboration)
    assert.ok(!item('Work history') && item('Archive conversation'))
    assert.equal(h.titleRenders(), 0)
    assert.equal(h.listeners.size, 0)
  }, { tooltip: true })
})

test('right-click history returns focus to the row, menu-button project move keeps its confirmation and returns focus to the button', async () => {
  const h = setup()
  await withStoreRoot(h.store, h.view, async ({ host }) => {
    const trigger = mustQuery(row(2), '.nav-open')
    await rightClick(row(2))
    await choose('Work history')
    assert.equal(h.listeners.size, 0)
    const history = mustQuery<HTMLElement>(document.body, '[role="dialog"]')
    assert.ok(history.contains(document.activeElement))
    assert.match(history.textContent!, /No work found/)
    await actKey(history, 'Escape')
    await waitForCondition(() => document.activeElement === trigger)
    await actPointerDown(more(2))
    await choose('Move to another project')
    const picker = mustQuery<HTMLElement>(document.body, '[role="dialog"]')
    assert.ok(picker.contains(document.activeElement))
    await actClick(buttonByText(picker, 'Beta'))
    const confirm = mustQuery<HTMLElement>(document.body, '[role="alertdialog"]')
    assert.match(confirm.textContent!, /entire history/)
    await actClick(buttonByText(confirm, 'Move'))
    await waitForCondition(() => document.activeElement === more(2))
    assert.deepEqual(h.calls, [
      [collaboration, 'work', { conversationId: 2, includeClosed: true, limit: 10, offset: 0 }, 2],
      [projects, 'attach', { projectId: 'b', fromProjectId: 'a', conversationId: 2 }, 2],
    ])
    assert.deepEqual(h.targets, [])
    assert.ok(!host.querySelector('[data-plugin-id]'))
  }, { tooltip: true })
})

test('a pending row write stays locked across reopening and releases its component on completion', async () => {
  const gate = deferred<void>()
  const h = setup(gate.promise)
  await withStoreRoot(h.store, h.view, async ({ host }) => {
    await actPointerDown(more(1))
    assert.ok(!host.querySelector('.project-title-prefix, .project-overview-trigger'))
    await choose('Remove from project')
    assert.equal(h.listeners.size, 0)
    await rightClick(row(1))
    assert.ok(item('Remove from project')?.hasAttribute('data-disabled'))
    await act(async () => gate.resolve())
    await choose('Remove from project')
    assert.deepEqual(h.calls, [
      [projects, 'detach', { projectId: 'a', conversationId: 1 }, 1],
      [projects, 'detach', { projectId: 'a', conversationId: 1 }, 1],
    ])
    assert.ok(!host.querySelector('[data-plugin-id]'))
  }, { tooltip: true })
})

test('mobile project picker stays in the drawer, navigation dismisses it and disable removes an open sheet', async () => {
  const viewport = mockMatchMedia(query => query.includes('max-width'), { innerWidth: 375 })
  try {
    const h = setup()
    await withStoreRoot(h.store, h.view, async () => {
      await actPointerDown(more(3))
      await choose('Link to project')
      const alpha = () => buttonByText(mustQuery(document.body, '.helmx-mobile-sheet'), 'Alpha')
      const review = () => mustQuery(document.body, '[role="alertdialog"]')
      await actClick(alpha())
      assert.deepEqual(h.calls, [])
      assert.match(review().textContent ?? '', /entire history/)
      await actClick(buttonByText(review(), 'Cancel'))
      assert.equal(alpha().getAttribute('aria-pressed'), 'true')
      assert.deepEqual(h.calls, [])
      await actClick(alpha())
      await actClick(buttonByText(review(), 'Link'))
      assert.deepEqual(h.calls, [[projects, 'attach', { projectId: 'a', conversationId: 3 }, 3]])
      assert.deepEqual(h.refreshed, [`${projects}/directory`])
      assert.equal(h.navigations(), 0)
      await rightClick(row(2))
      await choose('View all conversations')
      await actPointerDown(more(3))
      await choose('Link to project')
      await actClick(buttonByText(mustQuery(document.body, '.helmx-mobile-sheet'), 'New project'))
      assert.deepEqual(h.targets, [['overview?scope=groups%3Abuiltin%3Aprojects%2Fdirectory%2Fa&fixed=1', undefined], ['screen:builtin:projects/projects?dialog=create', undefined]])
      assert.equal(h.navigations(), 2)
      await rightClick(row(2))
      await choose('Move to another project')
      assert.ok(document.querySelector('.helmx-mobile-sheet'))
      await h.disable(projects)
      assert.ok(!document.querySelector('.helmx-mobile-sheet'))
    }, { tooltip: true })
  } finally { viewport.restore() }
})

test('sidebar and split overview menus navigate to the selected row’s project and conversation', async () => {
  const h = setup()
  h.store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs, [`${projects}/directory`]: {
    ...directory, byConversation: { 1: 'a', 2: 'b' },
  } } }))
  const home = 'screen:builtin:projects/projects?projectId=b&tab=home'
  const targets = [home, 'overview?scope=groups%3Abuiltin%3Aprojects%2Fdirectory%2Fb&fixed=1', `${home}&dialog=conversation-2`]
  await withStoreRoot(h.store, h.view, async ({ host, rerender }) => {
    for (const split of [false, true]) {
      if (split) await rerender(<ConversationOverview isSplit />)
      for (const label of ['Project home', 'View all conversations', 'Project conversation details']) {
        if (split) {
          const card = [...host.querySelectorAll('.overview-card')].find(c => c.querySelector('.overview-card-id')?.textContent === '#2')
          assert.ok(card)
          await actPointerDown(mustQuery(card, '.overview-card-actions button[aria-haspopup="menu"]'))
        } else await rightClick(row(2))
        await choose(label)
      }
      assert.deepEqual(h.targets.splice(0), targets.map(target => [target, split ? { split: true } : undefined]))
    }
    assert.deepEqual(h.calls, [])
    assert.deepEqual(h.store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  }, { tooltip: true })
})

test('a project picker survives the root moving from pending to recent', async () => {
  const h = setup()
  await withStoreRoot(h.store, h.view, async () => {
    const original = row(2)
    await rightClick(original)
    await choose('Move to another project')
    const dialog = mustQuery(document.body, '[role="dialog"]')
    await act(async () => h.store.updateLive(s => ({ ...s, conversations: s.conversations.filter(c => c.id !== 4) })))
    assert.ok(!original.isConnected && row(2) && dialog.isConnected)
    await actClick(buttonByText(dialog, 'Beta'))
    assert.ok(document.querySelector('[role="alertdialog"]'))
  }, { tooltip: true })
})

test('a directory update can move the row out of its group before the write settles without leaving a dialog or losing sidebar focus', async () => {
  const gate = deferred<void>()
  const h = setup(gate.promise)
  h.store.updateLive(s => ({ ...s, uiContributions: [...s.uiContributions, {
    pluginId: projects, surface: 'sidebar.item', spec: {
      id: 'projects', label: 'Projects', target: 'screen:builtin:projects/projects',
      conversationGroups: { doc: 'directory', groupParam: 'projectId', label: 'Project' },
    },
  }] }))
  await withStoreRoot(h.store, h.view, async ({ host }) => {
    const original = row(2)
    assert.equal(host.querySelector('.sidebar-directory-heading .sidebar-directory-name')?.textContent, 'Alpha')
    await rightClick(original)
    await choose('Move to another project')
    await actClick(buttonByText(mustQuery(document.body, '[role="dialog"]'), 'Beta'))
    await actClick(buttonByText(mustQuery(document.body, '[role="alertdialog"]'), 'Move'))
    assert.deepEqual(h.calls, [[projects, 'attach', { projectId: 'b', fromProjectId: 'a', conversationId: 2 }, 2]])
    await act(async () => h.store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs,
      [`${projects}/directory`]: { ...directory, revision: 2, byConversation: { 1: 'a', 2: 'b' } },
    } })))
    assert.ok(!original.isConnected && !document.querySelector('[role="dialog"], [role="alertdialog"]'))
    assert.ok(!host.querySelector('[data-conversation-id="2"]') && host.querySelector('[data-conversation-id="1"]'))
    await act(async () => gate.resolve())
    await waitForCondition(() => host.contains(document.activeElement))
    assert.equal(h.listeners.size, 0)
    assert.deepEqual(h.targets, [])
  }, { tooltip: true })
})

test('a failed header module offers diagnostics alongside working actions and retries on reopening', async () => {
  const h = setup()
  seedPluginClientModule(projects, 'composer.tsx', {})
  await withStoreRoot(h.store, h.view, async () => {
    await actPointerDown(more(2))
    assert.ok(item('Work history') && item('Archive conversation'))
    await choose(`Failed to load plugin component (${projects})`)
    assert.match(h.store.getNotices().at(-1)?.body ?? '', /ProjectHeader/)
    seedPluginClientModule(projects, 'composer.tsx', projectClient)
    await rightClick(row(2))
    await choose('Remove from project')
    assert.deepEqual(h.calls, [[projects, 'detach', { projectId: 'a', conversationId: 2 }, 2]])
  }, { tooltip: true })
})
