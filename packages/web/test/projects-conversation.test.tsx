import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { act, type ComponentType } from 'react'
import { afterEach, beforeAll, test } from 'vitest'
import { COMPOSER_TOOLBAR_SLOT, CONVERSATION_HEADER_SLOT, OVERVIEW_CARD_META_SLOT, type ComposerMenuSlotProps, type ComposerToolbarSlotProps, type ConversationHeaderSlotProps, type ConversationMenuItem } from '@helmx/protocol/browser'
import { PaneShortcutContext } from '@helmx/plugin-client'
import { DropdownMenu, DropdownMenuContent } from '@helmx/ui'
import type { ProjectDirectory } from '../../plugins/src/projects/contracts.js'
import { ConversationPane } from '../src/conversation/ConversationPane.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { createBuiltinHostHarness, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, flushMacrotask, mockMatchMedia, mustQuery, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { deferred, makeAsk, makeConversation, makePlugin, makeTestStore, stubStoreActions } from './helpers/fixtures.js'
import { clickMenuItem } from './helpers/dom-interactions.js'
import { withStoreRoot } from './helpers/host-store.js'
import { importCompiledPluginClient } from './helpers/plugin-namespace.js'

ensureHappyDom()
const pluginId = 'builtin:projects'
const module = 'composer.tsx'
const alpha = { id: 'alpha', label: 'Alpha', profileId: 'design', nodeId: 'build', cwd: '/src', mainConversationId: 1 }
const directory: ProjectDirectory = {
  revision: 1, groups: [alpha, { id: 'beta', label: 'Beta' }, { id: 'old', label: 'Legacy', archived: true }],
  byConversation: { 1: 'alpha', 2: 'alpha', 3: 'alpha' },
}
const conversations = ['Design', 'Review', 'Recent notes', 'Unassigned'].map((title, i) => makeConversation(i + 1, { title }))
const collaboration = 'builtin:collaboration'
let tracking: Record<string, unknown>
let client: Record<string, unknown>
beforeAll(async () => {
  mountSharedPluginNamespaces({ realHooks: true })
  tracking = await importCompiledPluginClient(collaboration, fileURLToPath(new URL('../../plugins/src/collaboration/client', import.meta.url)), 'tracking.tsx')
  client = await importCompiledPluginClient(pluginId, fileURLToPath(new URL('../../plugins/src/projects/client', import.meta.url)), module)
})
afterEach(() => { resetPluginClientCache(); resetHappyDom() })

function setup(loading = false, followUps = false) {
  const calls: unknown[] = [], targets: unknown[] = []
  const subscriptions = new Set<number>()
  const membership = { connected: true, hasValue: true, deleted: false, value: { projectId: 'alpha', joinedAt: 1 } }
  const tracked = { ...membership, value: 'open' }
  const store = makeTestStore({
    profiles: [{ id: 'design' }], nodes: [{ id: 'build', kind: 'byom', online: true }],
    conversations, conversationDetails: Object.fromEntries(conversations.map(c => [c.id, { ...c, entries: [] }])),
    plugins: [makePlugin({ id: pluginId, clientHashes: { [module]: 'seeded' } }), ...(followUps ? [makePlugin({ id: collaboration, clientHashes: { 'tracking.tsx': 'seeded' } })] : [])], pluginDocs: loading ? {} : { [`${pluginId}/directory`]: directory },
    uiContributions: [
      { pluginId, surface: 'sidebar.item', spec: { id: 'projects', label: 'Projects', target: `screen:${pluginId}/projects`, conversationGroups: { doc: 'directory', label: 'Project', groupParam: 'projectId' } } },
      ...(followUps ? [{ pluginId: collaboration, surface: 'plugin.slot' as const, spec: { id: 'follow-up-menu', target: CONVERSATION_HEADER_SLOT, scope: { topLevelOnly: true }, client: { module: 'tracking.tsx', export: 'TrackingHeader' } } }] : []),
      { pluginId, surface: 'workbench.panel', spec: { id: 'projects', label: 'Project', client: { module: 'index.tsx', export: 'ProjectsPanel' } } },
      { pluginId, surface: 'plugin.slot', spec: { id: 'project-header', target: CONVERSATION_HEADER_SLOT, scope: { topLevelOnly: true }, client: { module, export: 'ProjectHeader' } } },
      { pluginId, surface: 'plugin.slot', spec: { id: 'project-picker', target: COMPOSER_TOOLBAR_SLOT, client: { module, export: 'ProjectComposer' } } },
    ],
    actionOverrides: {
      ensurePluginDoc: async () => undefined,
      openTarget: (target, opts) => { targets.push([target, opts]) },
      invokePluginAction: async (_plugin, action, input, id) => { calls.push([action, input, id]); return {} },
      subscribeSessionDoc: key => { subscriptions.add(key.conversationId); return () => { subscriptions.delete(key.conversationId) } },
      getSessionDocState: key => key.pluginId === collaboration ? tracked : membership,
    },
  })
  seedPluginClientModule(pluginId, module, client)
  if (followUps) seedPluginClientModule(collaboration, 'tracking.tsx', tracking)
  return { store, calls, targets, subscriptions }
}
const button = (text: string | RegExp) => buttonByText(document.body, text)
const menuItem = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent === text)
const more = (root: ParentNode) => mustQuery<HTMLButtonElement>(root, '.pane-more-menu button')
async function openMenu(root: ParentNode) {
  const trigger = more(root)
  await act(async () => { trigger.focus(); trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
  await waitForCondition(() => !!menuItem('New topic (/new)'))
}

test('one project title opens the overview for its own conversation and protects locked and dirty right tabs', async () => {
  const { store, targets } = setup()
  store.actions.openRightConversation(2)
  await withStoreRoot(store, <><ConversationPane conversationId={1}/><ConversationPane conversationId={2} isSplit/></>, async ({ host }) => {
    const [primary, split] = host.querySelectorAll<HTMLElement>('.conversation-topbar')
    const main = mustQuery<HTMLButtonElement>(primary!, '.project-title-trigger')
    const review = mustQuery<HTMLButtonElement>(split!, '.project-title-trigger')
    assert.equal(main.getAttribute('aria-label'), 'Alpha · Main conversation · Project overview')
    assert.ok(main.querySelector('svg.lucide-star') && main.querySelector('svg.lucide-chevron-down'))
    assert.equal(review.getAttribute('aria-label'), 'Alpha · Project overview')
    assert.equal(review.title, 'Alpha · Project overview')
    assert.equal(split!.querySelectorAll('button[aria-label*="Project overview"]').length, 1)
    assert.equal(split!.querySelector('.project-title-prefix')?.textContent, 'Alpha/')
    assert.equal(split!.querySelector('.pane-title-btn')?.textContent, 'Review')
    await act(async () => store.actions.setRightLocked(true))
    await actClick(review)
    assert.match(store.getNotices().at(-1)!.title, /Unlock/)
    assert.equal(store.getRightStage().activeKey, 'c:2')
    await act(async () => {
      store.actions.setRightLocked(false)
      store.setWorkspaceTabDynamicMeta('c:2', { dirty: true }, 'split')
    })
    await actClick(review)
    assert.deepEqual(store.getRightStage().tabs, [
      { kind: 'conversation', conversationId: 2 },
      { kind: 'workbench', conversationId: 2, tab: `plugin:${pluginId}/projects` },
    ])
    assert.equal(store.getState().rightTabMeta.get('c:2')?.dirty, true)
    assert.deepEqual(targets, [])
  })
})

test('the header menu links only to the verified main conversation in the same pane', async () => {
  const { store, targets } = setup()
  await withStoreRoot(store, <ConversationPane conversationId={2} isSplit/>, async ({ host }) => {
    const split = mustQuery<HTMLElement>(host, '.conversation-topbar')
    await openMenu(split)
    await clickMenuItem(menuItem('Open main conversation'), more(split))
    const replace = (group: ProjectDirectory['groups'][number]) => act(async () => store.updateLive(s => ({ ...s,
      pluginDocs: { [`${pluginId}/directory`]: { ...directory, groups: [group] } },
    })))
    await replace({ ...alpha, mainConversationId: 3 })
    await openMenu(split)
    await clickMenuItem(menuItem('Open main conversation'), more(split))
    assert.deepEqual(targets, ['conversation:1', 'conversation:3'].map(link => [link, { split: true }]))
    await replace({ ...alpha, mainConversationId: 4 })
    await openMenu(split)
    assert.ok(!menuItem('Open main conversation'))
    await replace({ ...alpha, mainConversationId: 3 })
    assert.ok(menuItem('Open main conversation'))
    await act(async () => store.updateLive(s => ({ ...s, conversations: conversations.filter(c => c.id !== 3) })))
    assert.ok(!menuItem('Open main conversation'))
    await replace({ ...alpha, archived: true })
    assert.ok(!menuItem('Open main conversation'))
  })
})

test('a tiled conversation keeps its project navigation outside the global right stage', async () => {
  const { store, targets } = setup()
  await withStoreRoot(store, <PaneShortcutContext.Provider value="tile"><ConversationPane conversationId={2}/></PaneShortcutContext.Provider>, async ({ host }) => {
    const trigger = mustQuery<HTMLButtonElement>(host, '.project-title-trigger')
    assert.equal(trigger.title, 'Alpha · Project home')
    await actClick(trigger)
    assert.deepEqual(targets, [['screen:builtin:projects/projects?projectId=alpha&tab=home', undefined]])
    assert.ok(!store.getNavSlice().rightOpen)
  })
})

test('desktop main opens the workbench only on request and respects a collapsed or closed panel', async () => {
  const viewport = mockMatchMedia(q => q.includes('min-width'), { innerWidth: 1320 })
  try {
    const { store } = setup()
    await withStoreRoot(store, <ConversationPane conversationId={1}/>, async ({ host, rerender }) => {
      const overview = () => mustQuery<HTMLButtonElement>(host, '.project-title-trigger')
      assert.equal(overview().getAttribute('aria-expanded'), 'false')
      assert.equal(store.getNavSlice().rightStage.tabs.length, 0)
      assert.equal(store.getNavSlice().focusedPanel, 'primary')
      await actClick(overview())
      assert.equal(overview().getAttribute('aria-expanded'), 'true')
      assert.equal(store.getNavSlice().rightStage.tabs.length, 1)
      await actClick(overview())
      assert.ok(!store.getNavSlice().rightOpen)
      await rerender(<ConversationPane conversationId={2}/>)
      await rerender(<ConversationPane conversationId={1}/>)
      assert.ok(!store.getNavSlice().rightOpen)
      await actClick(overview())
      assert.equal(store.getNavSlice().rightStage.tabs.length, 1)
      await act(async () => store.actions.closeRightStage())
      await rerender(<ConversationPane conversationId={2}/>)
      await rerender(<ConversationPane conversationId={1}/>)
      assert.ok(!store.getNavSlice().rightOpen)
    })
  } finally { viewport.restore() }
})

test('project header counts waiting trees once and opens a single mobile sheet without starting a split', async () => {
  const viewport = mockMatchMedia(q => q.includes('max-width'), { innerWidth: 375 })
  try {
    const { store, targets } = setup()
    const project = { ...alpha, name: 'Alpha', createdAt: 1, updatedAt: 1, resources: [] }
    stubStoreActions(store, { invokePluginAction: async (_, id) => {
      if (id === 'current') return { project, membership: { projectId: 'alpha', joinedAt: 1 } }
      if (id === 'artifacts') return { total: 0, items: [] }
      throw new Error(`Unexpected action ${id}`)
    } })
    store.updateLive(s => ({ ...s, conversations: [
      ...conversations, makeConversation(5, { parentConversationId: 2, pendingAskCount: 1 }),
      makeConversation(6, { parentConversationId: 2, status: 'blocked' }), makeConversation(7, { parentConversationId: 4, status: 'error' }),
    ] }))
    await withStoreRoot(store, <ConversationPane conversationId={1}/>, async ({ host }) => {
      const overview = mustQuery<HTMLButtonElement>(host, '.project-title-trigger')
      assert.match(overview.getAttribute('aria-label')!, /1 need attention/)
      assert.equal(overview.querySelector('.project-attention-count')?.textContent, '1')
      assert.equal(overview.getAttribute('aria-haspopup'), 'dialog')
      assert.ok(!store.getNavSlice().rightOpen)
      await actClick(overview)
      const sheet = mustQuery<HTMLElement>(document.body, '.helmx-mobile-sheet')
      assert.match(sheet.textContent!, /Alpha/)
      assert.match(sheet.textContent!, /Recent artifacts/)
      assert.ok(buttonByText(sheet, 'Project home'))
      assert.ok(buttonByText(sheet, 'Needs attention 1'))
      assert.equal(document.querySelectorAll('[role="dialog"]').length, 1)
      assert.ok(!store.getNavSlice().rightOpen)
      await act(async () => store.updateLive(s => ({ ...s, pluginDocs: { [`${pluginId}/directory`]: { ...directory, byConversation: {} } } })))
      assert.ok(!document.querySelector('.helmx-mobile-sheet') && !host.querySelector('.project-title-trigger'))
      assert.deepEqual(targets, [])
    })
  } finally { viewport.restore() }
})

test('the project sheet shows three live issues and routes to the requesting descendant without loading details', async () => {
  const viewport = mockMatchMedia(q => q.includes('max-width'), { innerWidth: 375 })
  try {
    const { store, targets } = setup()
    const project = { ...alpha, name: 'Alpha', createdAt: 1, updatedAt: 1, resources: [] }
    const reads: string[] = []
    stubStoreActions(store, { invokePluginAction: async (_, id) => {
      reads.push(id)
      if (id === 'current') return { project, membership: { projectId: 'alpha', joinedAt: 1 } }
      if (id === 'artifacts') return { total: 0, items: [] }
      throw new Error(`Unexpected action ${id}`)
    } })
    const question = makeAsk({ conversationId: 5, kind: 'question', title: 'Clarifying Questions',
      inputSchema: { type: 'object', properties: { q1: { type: 'string', title: 'Include private notes?' } } } })
    const approval = makeAsk({ conversationId: 3, id: 'db', title: 'Allow database changes?' })
    store.updateLive(s => ({ ...s, conversations: [
      conversations[0]!, makeConversation(2, { title: 'Export', updatedAt: 90 }),
      makeConversation(3, { title: 'Migration', updatedAt: 80, pendingAskCount: 1 }),
      makeConversation(4, { title: 'Outside', updatedAt: 999, status: 'error' }),
      makeConversation(5, { parentConversationId: 2, pendingAskCount: 1, updatedAt: 40 }),
      makeConversation(6, { parentConversationId: 2, status: 'blocked', updatedAt: 50 }),
      makeConversation(7, { title: 'Tests', updatedAt: 70, ownedBy: 'helmx' }),
      makeConversation(8, { parentConversationId: 7, status: 'error', lastError: 'Device unavailable' }),
      makeConversation(9, { title: 'Older', updatedAt: 60, status: 'error' }),
      makeConversation(10, { title: 'Archived', updatedAt: 999, status: 'blocked', tags: ['helmx:archived'] }),
    ], pendingAsks: [question, approval], pluginDocs: { [`${pluginId}/directory`]: {
      ...directory, byConversation: { ...directory.byConversation, 7: 'alpha', 9: 'alpha', 10: 'alpha' },
    } } }))
    await withStoreRoot(store, <ConversationPane conversationId={1}/>, async ({ host }) => {
      const overview = mustQuery<HTMLButtonElement>(host, '.project-title-trigger')
      const sheet = () => mustQuery<HTMLElement>(document.body, '.helmx-mobile-sheet')
      const list = () => mustQuery<HTMLElement>(sheet(), '[aria-label="Needs your attention"]')
      const rows = () => [...list().querySelectorAll<HTMLElement>('[data-conversation-id]')].map(el => el.dataset.conversationId)
      assert.deepEqual(reads, [])
      await actClick(overview)
      assert.ok(buttonByText(sheet(), 'Needs attention 4'))
      assert.deepEqual(rows(), ['2', '3', '7'])
      assert.match(list().textContent!, /Include private notes\?.*Answer.*Allow database changes\?.*Review approval.*Device unavailable/)
      assert.deepEqual(reads.sort(), ['artifacts', 'current'])
      const old = buttonByText(list(), 'Answer')
      await act(async () => store.updateLive(s => ({ ...s, pendingAsks: [{ ...question, id: 'replacement' }, approval] })))
      assert.ok(!old.isConnected)
      await actClick(buttonByText(list(), 'Answer'))
      assert.ok(!document.querySelector('.helmx-mobile-sheet'))
      assert.deepEqual(targets.at(-1), ['conversation:5', undefined])
      await actClick(overview)
      await act(async () => store.updateLive(s => ({ ...s, pendingAsks: [approval], conversations: s.conversations.filter(c => c.parentConversationId !== 2) })))
      assert.deepEqual(rows(), ['3', '7', '9'])
      assert.doesNotMatch(list().textContent!, /Include private notes/)
      await actClick(buttonByText(list(), /Device unavailable/))
      assert.deepEqual(targets.at(-1), ['conversation:8', undefined])
      await actClick(overview)
      await actClick(buttonByText(list(), 'Review approval'))
      assert.deepEqual(targets.at(-1), ['conversation:3', undefined])
    })
  } finally { viewport.restore() }
})

test('more menu binds tracking and membership changes to its own conversation and confirms a move after menu dismissal', async () => {
  const { store, calls, subscriptions } = setup(false, true)
  await withStoreRoot(store, <><ConversationPane conversationId={1}/><ConversationPane conversationId={2} isSplit/></>, async ({ host }) => {
    const [primary, split] = host.querySelectorAll<HTMLElement>('.conversation-topbar')
    assert.equal(subscriptions.size, 0)
    await openMenu(split!)
    assert.deepEqual([...subscriptions], [2])
    await clickMenuItem(menuItem('Mark resolved'), more(split!))
    assert.equal(subscriptions.size, 0)
    await openMenu(primary!)
    await clickMenuItem(menuItem('Unset main conversation'), more(primary!))
    await openMenu(split!)
    await clickMenuItem(menuItem('Set as main conversation'), more(split!))
    await openMenu(split!)
    const move = menuItem('Move to another project')!
    await act(async () => move.focus())
    await actKey(move, 'Enter')
    assert.ok(!document.querySelector('[role="menu"]'))
    const picker = mustQuery<HTMLElement>(document.body, '[role="dialog"]')
    assert.doesNotMatch(picker.textContent!, /Alpha|Legacy/)
    await actClick(button('Beta'))
    assert.match(mustQuery(document.body, '[role="alertdialog"]').textContent!, /entire history/)
    await actClick(button('Cancel'))
    assert.equal(calls.length, 3)
    await actClick(button('Beta'))
    await actClick(buttonByText(mustQuery(document.body, '[role="alertdialog"]'), 'Move'))
    await waitForCondition(() => !document.querySelector('[role="dialog"], [role="alertdialog"]'))
    await waitForCondition(() => document.activeElement === more(split!))
    await openMenu(split!)
    await clickMenuItem(menuItem('Remove from project'), more(split!))
    assert.deepEqual(calls, [
      ['track', { conversationId: 2, tracking: 'resolved' }, 2],
      ['set_main', { projectId: 'alpha', conversationId: null, expectedMainConversationId: 1 }, 1],
      ['set_main', { projectId: 'alpha', conversationId: 2, expectedMainConversationId: 1 }, 2],
      ['attach', { projectId: 'beta', conversationId: 2, fromProjectId: 'alpha' }, 2],
      ['detach', { projectId: 'alpha', conversationId: 2 }, 2],
    ])
  })
})

test('conversation menus open project home, scoped conversations and member details in their own pane', async () => {
  const { store, targets } = setup()
  await withStoreRoot(store, <><ConversationPane conversationId={1}/><ConversationPane conversationId={2} isSplit/></>, async ({ host }) => {
    const [primary, split] = host.querySelectorAll<HTMLElement>('.conversation-topbar')
    await openMenu(primary!)
    await clickMenuItem(menuItem('Project home'), more(primary!))
    await openMenu(split!)
    await clickMenuItem(menuItem('View all conversations'), more(split!))
    await openMenu(split!)
    await clickMenuItem(menuItem('Project conversation details'), more(split!))
    const home = 'screen:builtin:projects/projects?projectId=alpha&tab=home'
    assert.deepEqual(targets, [
      [home, undefined],
      ['overview?scope=groups%3Abuiltin%3Aprojects%2Fdirectory%2Falpha&fixed=1', { split: true }],
      [`${home}&dialog=conversation-2`, { split: true }],
    ])
  })
})

test('a member row offers its own project details without loading a project panel', async () => {
  const Header = client.ProjectHeader as ComponentType<ConversationHeaderSlotProps>
  const h = createBuiltinHostHarness({ pluginId })
  h.port.getPluginDocValue = () => directory
  let items: readonly ConversationMenuItem[] = []
  const register = (next: readonly ConversationMenuItem[]) => { items = next; return () => { items = [] } }
  await h.withMount(<Header conversation={conversations[2]!} menuOnly menuOpen mobile={false} isSplit registerMenuItems={register} />, async () => {
    const details = items.find(item => item.label === 'Project conversation details')
    assert.ok(details && !details.disabled)
    details.onSelect()
    assert.deepEqual(h.logs.splitScreens, ['screen:builtin:projects/projects?projectId=alpha&tab=home&dialog=conversation-3'])
    assert.deepEqual(h.logs.actions, [])
  })
})

test('disabling Projects leaves the independent follow-up menu active', async () => {
  const { store, calls } = setup(false, true)
  await withStoreRoot(store, <ConversationPane conversationId={1}/>, async ({ host }) => {
    await openMenu(host)
    assert.ok(menuItem('Remove from project') && menuItem('Mark resolved'))
    await act(async () => store.updateLive(s => ({ ...s, plugins: s.plugins.filter(p => p.id !== pluginId),
      uiContributions: s.uiContributions.filter(item => item.pluginId !== pluginId) })))
    assert.ok(!menuItem('Remove from project') && menuItem('Mark resolved'))
    await clickMenuItem(menuItem('Mark resolved'), more(host))
    assert.deepEqual(calls, [['track', { conversationId: 1, tracking: 'resolved' }, 1]])
    await openMenu(host)
    await act(async () => store.updateLive(s => ({ ...s, plugins: [], uiContributions: [] })))
    assert.ok(!menuItem('Mark resolved') && menuItem('New topic (/new)'))
  })
})

test('loading, unassigned and disabled states keep the original title and clean up open project surfaces on mobile', async () => {
  const viewport = mockMatchMedia(query => /max-width|coarse/.test(query), { innerWidth: 360 })
  try {
    const { store, calls, targets } = setup(true)
    await withStoreRoot(store, <ConversationPane conversationId={4}/>, async ({ host }) => {
      const prefix = () => host.querySelector<HTMLButtonElement>('.project-title-trigger')
      assert.ok(!prefix())
      await openMenu(host)
      assert.ok(menuItem('Loading projects…')?.hasAttribute('data-disabled'))
      const setDirectory = (data: ProjectDirectory) => act(async () => store.updateLive(s => ({ ...s, pluginDocs: { [`${pluginId}/directory`]: data } })))
      await setDirectory(directory)
      assert.ok(!prefix() && !menuItem('Move to another project'))
      await clickMenuItem(menuItem('Link to project'), more(host))
      await actClick(buttonByText(mustQuery(document.body, '.helmx-mobile-sheet'), 'Alpha'))
      await waitForCondition(() => !document.querySelector('.helmx-mobile-sheet'))
      await flushMacrotask(0)
      assert.deepEqual(calls, [['attach', { projectId: 'alpha', conversationId: 4 }, 4]])
      await setDirectory({ ...directory, byConversation: { ...directory.byConversation, 4: 'alpha' } })
      const trigger = prefix()!
      trigger.focus()
      await actClick(trigger)
      assert.deepEqual(targets, [])
      await actKey(mustQuery(document.body, '.helmx-mobile-sheet'), 'Escape')
      await waitForCondition(() => document.activeElement === trigger)
      await openMenu(host)
      await clickMenuItem(menuItem('Move to another project'), more(host))
      assert.ok(buttonByText(mustQuery(document.body, '.helmx-mobile-sheet'), 'Beta'))
      await act(async () => store.updateLive(s => ({ ...s, plugins: [], uiContributions: [] })))
      assert.ok(!prefix() && !document.querySelector('.helmx-mobile-sheet'))
      assert.equal(host.querySelector('.pane-title-btn')?.textContent, 'Unassigned')
      await openMenu(host)
      assert.ok(!menuItem('Remove from project') && !menuItem('Link to project'))
    })
  } finally { viewport.restore() }
})

const scope = { pluginId, id: 'alpha' }
function standby(onAction: () => unknown = () => ({ resources: [{ id: 'doc', kind: 'workspace', nodeId: 'local', cwd: '/docs', name: 'Docs' }] })) {
  const Picker = client.ProjectComposer as ComponentType<ComposerToolbarSlotProps>
  const h = createBuiltinHostHarness({ pluginId, onAction })
  h.port.getPluginDocValue = () => directory
  const changes: unknown[] = []
  const setDraftScope: ComposerToolbarSlotProps['setDraftScope'] = (scope, env) => changes.push([scope, env])
  const picker = (draftScope?: typeof scope) => <Picker setDraftScope={setDraftScope} draftScope={draftScope}/>
  return { h, changes, picker }
}

test('standby with only archived projects offers creation in the composer menu', async () => {
  const { h, picker } = standby()
  const MenuItem = client.ProjectMenuItem as ComponentType<ComposerMenuSlotProps>
  const archived = { ...directory, groups: directory.groups.filter(group => group.archived) }
  h.port.getPluginDocValue = () => archived
  await h.withMount(<>{picker()}<DropdownMenu defaultOpen><DropdownMenuContent><MenuItem/></DropdownMenuContent></DropdownMenu></>, async ({ container }) => {
    assert.ok(!container.querySelector('.project-composer-trigger'))
    await clickMenuItem(menuItem('New project'))
    assert.deepEqual(h.logs.screens, ['screen:builtin:projects/projects?dialog=create'])
  })
})

test('standby picker shows a text label, searches with the keyboard and creates a project', async () => {
  const { h, changes, picker } = standby()
  await h.withMount(picker(), async ({ container }) => {
    const trigger = buttonByText(container, 'Choose project')
    await actClick(trigger)
    const search = mustQuery<HTMLInputElement>(document.body, '[role="combobox"]')
    assert.ok(document.activeElement === search)
    assert.deepEqual([...document.querySelectorAll('[role="option"]')].map(row => row.textContent), ['Alpha', 'Beta', 'New project'])
    await actKey(search, 'ArrowDown')
    assert.equal(document.getElementById(search.getAttribute('aria-activedescendant')!)?.textContent, 'Beta')
    await actType(search, 'no match')
    assert.match(document.body.textContent!, /No matches/)
    await actKey(search, 'Escape')
    assert.equal(search.value, '')
    await actKey(search, 'Escape')
    await waitForCondition(() => document.activeElement === trigger)
    await actClick(trigger)
    const input = mustQuery<HTMLInputElement>(document.body, '[role="combobox"]')
    await actType(input, 'ALP')
    await actKey(input, 'Enter', { isComposing: true })
    assert.deepEqual(changes, [])
    await actKey(input, 'Enter')
    assert.deepEqual(changes, [[scope, { nodeId: 'build', cwd: '/src' }]])
    await actClick(trigger)
    await actClick(button('New project'))
    assert.deepEqual(h.logs.screens, ['screen:builtin:projects/projects?dialog=create'])
  })
})

test('scoped standby offers another project, working directories, profile defaults and an independent draft together', async () => {
  const { h, changes, picker } = standby()
  await h.withMount(picker(scope), async ({ container }) => {
    const trigger = buttonByText(container, 'Alpha')
    assert.equal(h.logs.actions.length, 0)
    await actClick(trigger)
    const search = mustQuery<HTMLInputElement>(document.body, '[role="combobox"]')
    await actType(search, '/docs')
    await actKey(search, 'Enter')
    for (const label of ['Use profile defaults', 'No project', 'Beta']) {
      await actClick(trigger)
      await actClick(button(label))
    }
    const defaults = { nodeId: undefined, cwd: undefined }
    assert.deepEqual(changes, [[scope, { nodeId: 'local', cwd: '/docs' }], [scope, defaults], [undefined, defaults], [{ pluginId, id: 'beta' }, defaults]])
  })
})

test('mobile project sheet returns focus on Escape and preserves the destination editor focus after switching', async () => {
  const viewport = mockMatchMedia(query => /max-width|coarse/.test(query), { innerWidth: 375 })
  try {
    const { h, changes, picker } = standby()
    await h.withMount(<>{picker(scope)}<textarea aria-label="New draft"/></>, async ({ container }) => {
      const trigger = buttonByText(container, 'Alpha')
      const editor = mustQuery<HTMLTextAreaElement>(container, 'textarea')
      await act(async () => trigger.focus())
      await actClick(trigger)
      const sheet = mustQuery<HTMLElement>(document.body, '.helmx-mobile-sheet')
      assert.ok(document.activeElement === sheet)
      const search = mustQuery<HTMLInputElement>(sheet, '[role="combobox"]')
      await actType(search, 'bet')
      await actKey(search, 'Escape')
      assert.equal(search.value, '')
      await actKey(sheet, 'Escape')
      await waitForCondition(() => document.activeElement === trigger)
      await actClick(trigger)
      await actClick(buttonByText(mustQuery(document.body, '.helmx-mobile-sheet'), 'Beta'))
      assert.deepEqual(changes, [[{ pluginId, id: 'beta' }, { nodeId: undefined, cwd: undefined }]])
      editor.focus()
      await flushMacrotask()
      assert.ok(document.activeElement === editor)
    })
  } finally { viewport.restore() }
})

test('loading, archived and missing project scopes can return to an independent draft without fetching stale directories', async () => {
  const { h, changes, picker } = standby()
  let data: ProjectDirectory | undefined
  h.port.getPluginDocValue = () => data
  await h.withMount(picker(scope), async ({ container, rerender }) => {
    await actClick(buttonByText(container, 'Loading project…'))
    await actClick(button('No project'))
    data = directory
    await rerender(picker({ pluginId, id: 'old' }))
    await actClick(buttonByText(container, 'Archived · Legacy'))
    await actClick(button('No project'))
    await rerender(picker({ pluginId, id: 'deleted' }))
    await actClick(buttonByText(container, 'Project unavailable'))
    await actClick(button('No project'))
    assert.deepEqual(changes, Array(3).fill([undefined, { nodeId: undefined, cwd: undefined }]))
    assert.equal(h.logs.actions.length, 0)
  })
})

test('standby can retry missing directory data and choose profile defaults for a project with no workspaces', async () => {
  let retries = 0, requests = 0
  const { h, picker, changes } = standby(() => {
    if (++requests === 1) throw new Error('Could not load workspaces')
    return { resources: [] }
  })
  h.port.hasPluginDoc = () => true
  h.port.getPluginDocValue = () => retries ? directory : undefined
  h.port.retryPluginDoc = async () => { retries++ }
  await h.withMount(picker(scope), async ({ container, rerender }) => {
    await actClick(buttonByText(container, 'Project unavailable'))
    assert.match(document.body.textContent!, /Projects unavailable/)
    await actClick(button('Retry'))
    await rerender(picker(scope))
    assert.equal(retries, 1)
    assert.match(document.body.textContent!, /Could not load workspaces/)
    await actClick(button('Retry'))
    await actClick(button('Use profile defaults'))
    assert.deepEqual(changes, [[scope, { nodeId: undefined, cwd: undefined }]])
  })
})

test('archiving a project while the picker is open discards late workspace results and keeps other projects selectable', async () => {
  const request = deferred<unknown>()
  const { h, picker, changes } = standby(() => request.promise)
  await h.withMount(picker(scope), async ({ container, rerender }) => {
    await actClick(buttonByText(container, 'Alpha'))
    assert.equal(h.logs.actions.length, 1)
    const archived = { ...directory, revision: 2, groups: directory.groups.map(g => g === alpha ? { ...alpha, archived: true } : g) }
    h.port.getPluginDocValue = () => archived
    await rerender(picker(scope))
    await act(async () => request.resolve({ resources: [{ kind: 'workspace', id: 'late', name: 'Stale', cwd: '/late', nodeId: 'local' }] }))
    assert.equal(buttonByText(container, 'Archived · Alpha').getAttribute('aria-expanded'), 'true')
    assert.deepEqual([...document.querySelectorAll('[role="option"]')].map(row => row.textContent), ['No project', 'Beta', 'New project'])
    await actClick(button('Beta'))
    assert.deepEqual(changes, [[{ pluginId, id: 'beta' }, { nodeId: undefined, cwd: undefined }]])
  })
})

test('mobile project shortcuts count the same roots as the scoped overview and navigate with their filters', async () => {
  const viewport = mockMatchMedia(query => /max-width|coarse/.test(query), { innerWidth: 375 })
  try {
    const { store, targets } = setup(false, true)
    const project = { ...alpha, name: 'Alpha', createdAt: 1, updatedAt: 1, resources: [] }
    stubStoreActions(store, { invokePluginAction: async (_, id, input) => {
      if (id === 'current') return { project, membership: { projectId: 'alpha', joinedAt: 1 } }
      if (id === 'activity') {
        assert.deepEqual(input, { projectId: 'alpha', rootId: 3 })
        return { items: [{ conversation: conversations[2], bucket: 'attention', targetConversationId: 3,
          report: { kind: 'blocked', summary: 'The invoice rules need clarification' } }], total: 1, unavailable: [] }
      }
      if (id === 'artifacts') return { total: 0, items: [] }
      throw new Error(`Unexpected action ${id}`)
    } })
    const scope = { pluginId, id: alpha.id }
    store.updateLive(s => ({ ...s, conversations: [
      ...conversations, makeConversation(5, { parentConversationId: 2, status: 'working' }),
      makeConversation(6, { parentConversationId: 2, status: 'working' }), makeConversation(7, { parentConversationId: 4, status: 'blocked' }),
      makeConversation(8, { status: 'working', tags: ['helmx:archived'] }), makeConversation(9, { status: 'working', ownedBy: 'helmx' }),
    ], uiContributions: [...s.uiContributions, {
      pluginId: collaboration, surface: 'plugin.slot', spec: { id: 'follow-up-badge', target: OVERVIEW_CARD_META_SLOT, trackingDoc: 'tracking-index', client: { module: 'tracking.tsx', export: 'TrackingBadge' } },
    }], pluginDocs: {
      [`${pluginId}/directory`]: { ...directory, byConversation: { ...directory.byConversation, 8: 'alpha', 9: 'alpha' } },
      [`${collaboration}/revision`]: { revision: 1 },
      [`${collaboration}/tracking-index`]: { byConversation: { 1: 'open', 2: 'open', 3: 'open' }, attentionScopes: { 1: [null], 2: [scope], 3: [scope] } },
    } }))
    await withStoreRoot(store, <ConversationPane conversationId={1}/>, async ({ host }) => {
      const overview = mustQuery<HTMLButtonElement>(host, '.project-title-trigger')
      const sheet = () => mustQuery<HTMLElement>(document.body, '.helmx-mobile-sheet')
      assert.equal(overview.querySelector('.project-attention-count')?.textContent, '1')
      await actClick(overview)
      assert.match(sheet().textContent!, /The invoice rules need clarification/)
      assert.doesNotMatch(sheet().textContent!, /Answer|Review approval/)
      const oldReview = buttonByText(sheet(), 'Review')
      await act(async () => store.updateLive(s => ({ ...s,
        conversations: [...s.conversations, makeConversation(13, { parentConversationId: 3, pendingAskCount: 1 })],
        pendingAsks: [makeAsk({ conversationId: 13, kind: 'approval', title: 'Confirm invoice' })],
      })))
      assert.ok(!oldReview.isConnected && buttonByText(sheet(), 'Review approval'))
      assert.doesNotMatch(sheet().textContent!, /The invoice rules/)
      await act(async () => store.updateLive(s => ({ ...s, conversations: s.conversations.filter(c => c.id !== 13), pendingAsks: [] })))
      assert.match(sheet().textContent!, /The invoice rules need clarification/)
      await actClick(buttonByText(sheet(), 'Review'))
      assert.deepEqual(targets.pop(), ['conversation:3', undefined])
      await actClick(overview)
      assert.ok(buttonByText(sheet(), 'Running 2'))
      await actClick(buttonByText(sheet(), 'Needs attention 1'))
      assert.ok(!document.querySelector('.helmx-mobile-sheet'))
      await actClick(overview)
      await act(async () => store.updateLive(s => ({ ...s, plugins: s.plugins.filter(p => p.id !== collaboration) })))
      assert.ok(buttonByText(sheet(), 'Needs attention 0'))
      assert.doesNotMatch(sheet().textContent!, /The invoice rules need clarification/)
      await actClick(buttonByText(sheet(), 'Running 2'))
      assert.ok(!document.querySelector('.helmx-mobile-sheet'))
      const url = 'overview?scope=groups%3Abuiltin%3Aprojects%2Fdirectory%2Falpha&fixed=1&bucket='
      assert.deepEqual(targets, [[url + 'needs_attention&source=all', undefined], [url + 'running&source=all', undefined]])
    })
  } finally { viewport.restore() }
})
