import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act } from 'react'
import { afterEach, beforeAll, test } from 'vitest'
import { CONVERSATION_HEADER_SLOT, OVERVIEW_CARD_META_SLOT, OVERVIEW_CARD_PROGRESS_SLOT, type ConversationHeaderSlotProps, type ConversationSummary, type ConversationTreeQuery } from '@helmx/protocol/browser'
import { applyEventFrame } from '../src/lib/live-state.js'
import { Sidebar } from '../src/shell/Sidebar.js'
import { OverviewCardSlot } from '../src/overview/OverviewRunningCard.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { ConversationOverview } from '../src/overview/ConversationOverview.js'
import { useHelmxStore } from '../src/lib/store-context.js'
import { ScreenSidebarSlotProvider } from '../src/shell/ScreenSidebarSlotProvider.js'
import { SidebarConversationList } from '../src/shell/SidebarConversationList.js'
import { actClick, actEvent, actKey, buttonByText, mockMatchMedia, mustQuery, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { actPointerDown, clickMenuItem, escapeMenu, getByRole, queryByRole } from './helpers/dom-interactions.js'
import { deferred, makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'
import { archiveQueryFixture, withOverviewStoreRoot } from './helpers/overview-harness.js'
import { withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { importBuiltinClientModule } from './helpers/builtin-clients.js'

const projects = 'builtin:projects'
const directory = { revision: 1, defaultGroupId: 'b', groups: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }], byConversation: { 1: 'a', 2: 'a', 3: 'b' } }
const contributions = [
  [projects, 'composer.tsx', 'ProjectHeader'], ['test:titles', 'title.tsx', 'Title'],
] as const
let projectClient: Record<string, unknown>
beforeAll(async () => {
  projectClient = await importBuiltinClientModule(projects, 'composer.tsx')
})
afterEach(() => { resetPluginClientCache(); resetHappyDom() })

function SidebarRows() {
  const store = useHelmxStore()
  return <SidebarConversationList store={store} viewedConversationIds={new Set()} />
}

function setup(pending?: Promise<void>) {
  const calls: unknown[] = [], targets: unknown[] = [], refreshed: string[] = []
  let titleRenders = 0, navigations = 0
  seedPluginClientModule(projects, 'composer.tsx', projectClient)
  seedPluginClientModule('test:titles', 'title.tsx', { Title: () => { titleRenders++; return null } })
  const store = makeTestStore({
    conversations: [makeConversation(1), makeConversation(2), makeConversation(3), makeConversation(4, { parentConversationId: 2, status: 'blocked' })],
    primaryTarget: { kind: 'conversation', conversationId: 1 },
    plugins: contributions.map(([id, module]) => makePlugin({ id, clientHashes: { [module]: 'seeded' } })),
    uiContributions: contributions.map(([pluginId, module, name]) => ({ pluginId, surface: 'plugin.slot', spec: {
      id: 'header', target: CONVERSATION_HEADER_SLOT, scope: { topLevelOnly: true }, client: { module, export: name },
    } })),
    pluginDocs: { [`${projects}/directory`]: directory },
    actionOverrides: {
      retryPluginDoc: async (plugin, name) => refreshed.push(`${plugin}/${name}`),
      openTarget: (target, options) => { targets.push([target, options]) },
      invokePluginAction: async (plugin, action, input, id) => {
        calls.push([plugin, action, input, id])
        await pending
        return input
      },
    },
  })
  const disable = (id: string) => act(async () => store.updateLive(s => ({ ...s, plugins: s.plugins.filter(p => p.id !== id),
    uiContributions: s.uiContributions.filter(c => c.pluginId !== id) })))
  const view = <ScreenSidebarSlotProvider closeMobileSidebar={() => { navigations++ }}><SidebarRows /></ScreenSidebarSlotProvider>
  return { store, view, calls, targets, refreshed, disable, titleRenders: () => titleRenders, navigations: () => navigations }
}
const row = (id: number) => mustQuery<HTMLElement>(document.body, `.nav-item[data-conversation-id="${id}"]`)
const more = (id: number) => mustQuery<HTMLButtonElement>(row(id), 'button[aria-haspopup="menu"]')
const item = (name: string) => queryByRole(document.body, 'menuitem', { name, exact: true })
const choose = (name: string) => clickMenuItem(getByRole(document.body, 'menuitem', { name, exact: true }))
const rightClick = (el: HTMLElement) => actEvent(el, new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 80, clientY: 50 }))

test('查询领先时按每张卡片水位补充用量，菜单和运行来源保留各自的作用域', async () => {
  const pluginId = 'test:usage'
  const root = makeConversation(1, { title: 'Live root', tags: ['local'], contextUsage: { tokens: 1 } })
  const child = makeConversation(2, { title: 'Live worker', parentConversationId: 1, status: 'working', contextUsage: { tokens: 2 } })
  const other = makeConversation(3)
  const menu: ConversationSummary[] = []
  const label = (c: ConversationSummary) => `${c.title} ${c.contextUsage?.tokens ?? '-'}`
  seedPluginClientModule(pluginId, 'usage.tsx', {
    Meta: ({ rootConversation }: { rootConversation: ConversationSummary }) => <span data-meta="">{label(rootConversation)}</span>,
    Progress: ({ conversation }: { conversation: ConversationSummary }) => <span data-progress="">{label(conversation)}</span>,
    Header: Object.assign(({ conversation }: ConversationHeaderSlotProps) => { menu.push(conversation); return null }, { supportsMenuOnly: true }),
  })
  const store = makeTestStore({ primaryTarget: { kind: 'overview' }, kernelBootId: 'boot', conversations: [other, child, root],
    plugins: [makePlugin({ id: pluginId, clientHashes: { 'usage.tsx': 'seeded' } })],
    uiContributions: ([[OVERVIEW_CARD_META_SLOT, 'Meta'], [OVERVIEW_CARD_PROGRESS_SLOT, 'Progress'], [CONVERSATION_HEADER_SLOT, 'Header']] as const)
      .map(([target, name]) => ({ pluginId, surface: 'plugin.slot' as const, spec: {
        id: name, target, scope: { tags: ['page', 'local'] }, client: { module: 'usage.tsx', export: name },
      } })),
  })
  store.updateLive(s => ({ ...s, seq: 0 }))
  const publish = (summary: ConversationSummary, tokens: number) => act(async () => store.updateLive(s => applyEventFrame(s, {
    seq: s.seq + 1, event: { type: 'conversation.upsert', conversation: { ...summary, contextUsage: { tokens } } },
  })))
  const server = [{ ...root, title: 'Page root', tags: ['page'] }, { ...child, title: 'Page worker', tags: ['page'] }]
  const scoped = { ...root, title: 'Scoped', contextUsage: undefined }
  let queries = 0
  await withFetchJson({ 'POST /api/conversations/query': (call: RecordedFetchCall) => {
    queries++
    return { ...archiveQueryFixture(store, call.json as ConversationTreeQuery, server), seq: 3 }
  } }, () => withStoreRoot(store, <>
    <Sidebar /><ConversationOverview />
    <aside data-other-view="">
      <OverviewCardSlot summary={scoped} members={[]} />
      <OverviewCardSlot summary={scoped} members={[]} cursor={{ bootId: 'old', seq: 1 }} />
      <OverviewCardSlot summary={{ ...scoped, stateChangeSeq: 2 }} members={[]} cursor={{ bootId: 'boot', seq: 1 }} />
      <OverviewCardSlot summary={scoped} members={[]} cursor={{ bootId: 'boot', seq: 5 }} />
    </aside>
  </>, async ({ host }) => {
    const meta = () => host.querySelector('.overview-card [data-meta]')?.textContent
    const progress = () => host.querySelector('.overview-card [data-progress]')?.textContent
    const otherView = () => [...host.querySelectorAll('[data-other-view] [data-meta]')].map(el => el.textContent)
    const initial = queries
    assert.deepEqual([meta(), progress()], ['Page root -', 'Page worker -'])
    await actPointerDown(mustQuery(host, '.overview-card-actions button[aria-haspopup="menu"]'))
    assert.equal(label(menu.at(-1)!), 'Page root -')
    const before = menu.length
    await publish(root, 10)
    await publish(child, 20)
    assert.equal(menu.length, before)
    assert.deepEqual([meta(), progress()], ['Page root -', 'Page worker -'])
    await publish(root, 30)
    assert.deepEqual([meta(), progress(), label(menu.at(-1)!)], ['Page root 30', 'Page worker 20', 'Page root 30'])
    assert.deepEqual(menu.at(-1)!.tags, ['page'])
    assert.deepEqual(otherView(), ['Scoped -', 'Scoped -', 'Scoped -', 'Scoped -'])
    const caughtUp = menu.length
    await publish(child, 40)
    await publish(other, 50)
    assert.equal(menu.length, caughtUp)
    assert.equal(progress(), 'Page worker 40')
    await escapeMenu(document.querySelector('[role="menu"]'))
    await actPointerDown(more(1))
    assert.equal(label(menu.at(-1)!), 'Live root 30')
    await publish(root, 60)
    assert.equal(label(menu.at(-1)!), 'Live root 60')
    assert.deepEqual(otherView(), ['Scoped -', 'Scoped -', 'Scoped -', 'Scoped 60'])
    assert.equal(queries, initial)
  }, { tooltip: true }))
})

test('sidebar root menus share scoped actions, keep host items, skip header-only clients and update on disable', async () => {
  const h = setup()
  await withStoreRoot(h.store, h.view, async ({ host }) => {
    assert.ok(!host.querySelector('[data-plugin-id]'))
    await actPointerDown(more(2))
    for (const label of ['Pin', 'Rename', 'Archive', 'Delete', 'Move to another project']) assert.ok(item(label), label)
    assert.deepEqual(h.calls, [])
    await h.disable(projects)
    assert.ok(!item('Move to another project') && item('Archive'))
    assert.equal(h.titleRenders(), 0)
  }, { tooltip: true })
})

test('right-click project picker returns focus to the row, menu-button project move keeps its confirmation and returns focus to the button', async () => {
  const h = setup()
  await withStoreRoot(h.store, h.view, async ({ host }) => {
    const trigger = mustQuery(row(2), '.nav-open')
    await rightClick(row(2))
    await choose('Move to another project')
    const first = mustQuery<HTMLElement>(document.body, '[role="dialog"]')
    assert.ok(first.contains(document.activeElement))
    await actKey(first, 'Escape')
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
      [projects, 'move', { projectId: 'b', fromProjectId: 'a', conversationId: 2 }, 2],
    ])
    assert.deepEqual(h.targets, [])
    assert.ok(!host.querySelector('[data-plugin-id]'))
  }, { tooltip: true })
})

test('mobile project picker stays in the drawer, navigation dismisses it and disable removes an open sheet', async () => {
  const viewport = mockMatchMedia(query => query.includes('max-width'), { innerWidth: 375 })
  try {
    const h = setup()
    await withStoreRoot(h.store, h.view, async () => {
      await actPointerDown(more(3))
      await choose('Move to another project')
      const alpha = () => buttonByText(mustQuery(document.body, '.helmx-mobile-sheet'), 'Alpha')
      const review = () => mustQuery(document.body, '[role="alertdialog"]')
      await actClick(alpha())
      assert.deepEqual(h.calls, [])
      assert.match(review().textContent ?? '', /entire history/)
      await actClick(buttonByText(review(), 'Cancel'))
      assert.equal(alpha().getAttribute('aria-pressed'), 'true')
      assert.deepEqual(h.calls, [])
      await actClick(alpha())
      await actClick(buttonByText(review(), 'Move'))
      assert.deepEqual(h.calls, [[projects, 'move', { projectId: 'a', fromProjectId: 'b', conversationId: 3 }, 3]])
      assert.deepEqual(h.refreshed, [`${projects}/directory`])
      assert.equal(h.navigations(), 0)
      await rightClick(row(2))
      assert.ok(!item('View all conversations'))
      await escapeMenu(document.querySelector('[role="menu"]'))
      await actPointerDown(more(3))
      await choose('Move to another project')
      await actClick(buttonByText(mustQuery(document.body, '.helmx-mobile-sheet'), 'New project'))
      assert.deepEqual(h.targets, [['screen:builtin:projects/projects?dialog=create', undefined]])
      assert.equal(h.navigations(), 1)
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
  const resources = 'screen:builtin:projects/projects?projectId=b'
  const targets = ['overview?scope=groups%3Abuiltin%3Aprojects%2Fdirectory%2Fb&fixed=1', `${resources}&dialog=conversation-2`]
  await withOverviewStoreRoot(h.store, h.view, async ({ host, rerender }) => {
    for (const split of [false, true]) {
      if (split) await rerender(<ConversationOverview isSplit />)
      for (const label of split ? ['View all conversations', 'Project conversation details'] : ['Project conversation details']) {
        if (split) {
          const card = [...host.querySelectorAll('.overview-card')].find(c => c.querySelector('.overview-card-id')?.textContent === '#2')
          assert.ok(card)
          await actPointerDown(mustQuery(card, '.overview-card-actions button[aria-haspopup="menu"]'))
        } else {
          await rightClick(row(2))
          assert.ok(!item('View all conversations'))
        }
        await choose(label)
      }
      assert.deepEqual(h.targets.splice(0), (split ? targets : targets.slice(1)).map(target => [target, split ? { split: true } : undefined]))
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
    await actClick(row(2).querySelector('.sidebar-project-tag'))
    const original = row(2)
    await rightClick(original)
    await choose('Move to another project')
    await actClick(buttonByText(mustQuery(document.body, '[role="dialog"]'), 'Beta'))
    await actClick(buttonByText(mustQuery(document.body, '[role="alertdialog"]'), 'Move'))
    assert.deepEqual(h.calls, [[projects, 'move', { projectId: 'b', fromProjectId: 'a', conversationId: 2 }, 2]])
    await act(async () => h.store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs,
      [`${projects}/directory`]: { ...directory, revision: 2, byConversation: { 1: 'a', 2: 'b' } },
    } })))
    assert.ok(!original.isConnected && !document.querySelector('[role="dialog"], [role="alertdialog"]'))
    assert.ok(!host.querySelector('[data-conversation-id="2"]') && host.querySelector('[data-conversation-id="1"]'))
    await act(async () => gate.resolve())
    await waitForCondition(() => host.contains(document.activeElement))
    assert.deepEqual(h.targets, [])
  }, { tooltip: true })
})

test('a failed header module offers diagnostics alongside working actions and retries on reopening', async () => {
  const h = setup()
  seedPluginClientModule(projects, 'composer.tsx', {})
  await withStoreRoot(h.store, h.view, async () => {
    await actPointerDown(more(2))
    assert.ok(item('Rename') && item('Archive'))
    await choose(`Failed to load plugin component (${projects})`)
    assert.match(h.store.getNotices().at(-1)?.body ?? '', /ProjectHeader/)
    seedPluginClientModule(projects, 'composer.tsx', projectClient)
    await rightClick(row(2))
    await choose('Move to another project')
    await actClick(buttonByText(document.body, 'Beta'))
    await actClick(buttonByText(mustQuery(document.body, '[role="alertdialog"]'), 'Move'))
    assert.deepEqual(h.calls, [[projects, 'move', { projectId: 'b', fromProjectId: 'a', conversationId: 2 }, 2]])
  }, { tooltip: true })
})
