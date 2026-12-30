import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, type ComponentType } from 'react'
import { afterEach, beforeAll, onTestFinished, test } from 'vitest'
import { COMPOSER_SCOPE_SLOT, CONVERSATION_HEADER_SLOT, type ComposerScopePickerSlotProps, type ConversationHeaderSlotProps, type ConversationMenuItem } from '@helmx/protocol/browser'
import type { ProjectDirectory } from '../../plugins/src/projects/contracts.js'
import { MarkdownView } from '../src/conversation/MarkdownView.js'
import { ConversationPane } from '../src/conversation/ConversationPane.js'
import { resolveTargetString } from '../src/lib/types.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { createBuiltinHostHarness, importBuiltinClientModule } from './helpers/builtin-clients.js'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, flushMacrotask, mockMatchMedia, mustQuery, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { deferred, makeAsk, makeConversation, makePlugin, makeTestStore, stubStoreActions } from './helpers/fixtures.js'
import { clickMenuItem } from './helpers/dom-interactions.js'
import { withStoreRoot } from './helpers/host-store.js'

ensureHappyDom()
const pluginId = 'builtin:projects'
const module = 'composer.tsx'
const alpha = { id: 'alpha', label: 'Alpha', profileId: 'design', nodeId: 'build', cwd: '/src' }
const directory: ProjectDirectory = {
  revision: 1, defaultGroupId: 'beta', groups: [alpha, { id: 'beta', label: 'Beta' }, { id: 'old', label: 'Legacy', archived: true }],
  membership: 'session',
}
const conversations = ['Design', 'Review', 'Recent notes', 'Personal topic'].map((title, i) => makeConversation(i + 1, { title }))
let client: Record<string, unknown>
beforeAll(async () => {
  client = await importBuiltinClientModule(pluginId, module)
})
afterEach(() => { resetPluginClientCache(); resetHappyDom() })

function setup(loading = false) {
  const calls: unknown[] = [], targets: unknown[] = []
  const refreshed: string[] = []
  const members: Record<string, string> = { 1: 'alpha', 2: 'alpha', 3: 'alpha' }
  const membership = { connected: true, hasValue: true, deleted: false }
  const unassigned = { ...membership, value: null }
  const assigned = { ...membership, value: { projectId: 'alpha', joinedAt: 1 } }
  const store = makeTestStore({
    profiles: [{ id: 'design' }], nodes: [{ id: 'build', kind: 'byom', online: true }],
    conversations, conversationDetails: Object.fromEntries(conversations.map(c => [c.id, { ...c, entries: [] }])),
    plugins: [makePlugin({ id: pluginId, clientHashes: { [module]: 'seeded' } })], pluginDocs: loading ? {} : { [`${pluginId}/directory`]: directory },
    uiContributions: [
      { pluginId, surface: 'sidebar.item', spec: { id: 'projects', label: 'Projects', target: `screen:${pluginId}/projects`, conversationGroups: { doc: 'directory', membershipDoc: 'membership', membershipField: 'projectId', label: 'Project', groupParam: 'projectId' } } },
      { pluginId, surface: 'workbench.panel', spec: { id: 'projects', label: 'Project', client: { module: 'index.tsx', export: 'ProjectsPanel' } } },
      { pluginId, surface: 'plugin.slot', spec: { id: 'project-header', target: CONVERSATION_HEADER_SLOT, scope: { topLevelOnly: true }, client: { module, export: 'ProjectHeader' } } },
      { pluginId, surface: 'plugin.slot', spec: { id: 'project-picker', target: COMPOSER_SCOPE_SLOT, client: { module, export: 'ProjectComposer' } } },
    ],
    actionOverrides: {
      readGroupMemberships: async ({ conversationIds }) => ({ items: conversationIds.map(conversationId => ({ conversationId,
        status: 'known', groupId: members[conversationId] ?? null })) }),
      ensurePluginDoc: async () => undefined,
      retryPluginDoc: async (id, name) => refreshed.push(`${id}/${name}`),
      openTarget: (target, opts, onNavigate) => { targets.push([target, opts]); onNavigate?.() },
      invokePluginAction: async (_plugin, action, input, id) => { calls.push([action, input, id]); return {} },
      getSessionDocState: key => members[key.conversationId] ? assigned : unassigned,
    },
  })
  seedPluginClientModule(pluginId, module, client)
  return { store, calls, targets, refreshed, members }
}
const button = (text: string | RegExp) => buttonByText(document.body, text)
const menuItem = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent === text)
const more = (root: ParentNode) => mustQuery<HTMLButtonElement>(root, '.pane-more-menu button')
async function openMenu(root: ParentNode, select?: string) {
  const trigger = more(root)
  await act(async () => { trigger.focus(); trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
  await waitForCondition(() => !!menuItem('New topic (/new)'))
  if (select) await clickMenuItem(menuItem(select), more(root))
}

test('one project title opens the overview for its own conversation and protects locked and dirty right tabs', async () => {
  const { store, targets } = setup()
  store.actions.openRightConversation(2)
  await withStoreRoot(store, <><ConversationPane conversationId={1}/><ConversationPane conversationId={2} isSplit/></>, async ({ host }) => {
    const [primary, split] = host.querySelectorAll<HTMLElement>('.conversation-topbar')
    const design = mustQuery<HTMLButtonElement>(primary!, '.project-title-trigger')
    const review = mustQuery<HTMLButtonElement>(split!, '.project-title-trigger')
    assert.equal(design.getAttribute('aria-label'), 'Alpha · Project overview')
    assert.ok(design.querySelector('svg.lucide-chevron-down'))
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

test('desktop project title opens the workbench only on request and respects a collapsed or closed panel', async () => {
  onTestFinished(mockMatchMedia(q => q.includes('min-width'), { innerWidth: 1320 }).restore)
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
})

function mobileOverview() {
  const { store, targets, members } = setup()
  const reads: string[] = []
  const project = { ...alpha, name: 'Alpha', createdAt: 1, updatedAt: 1, resources: [] }
  stubStoreActions(store, { invokePluginAction: async (_, id) => {
    reads.push(id)
    if (id === 'current') return { project, membership: { projectId: 'alpha', joinedAt: 1 } }
    throw new Error(`Unexpected action ${id}`)
  } })
  return { store, targets, reads, members }
}

test('project header counts waiting trees once and opens a single mobile sheet without starting a split', async () => {
  onTestFinished(mockMatchMedia(q => q.includes('max-width'), { innerWidth: 375 }).restore)
  const { store, targets, members } = mobileOverview()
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
    assert.ok(sheet.querySelector('[aria-label="Project settings"]'))
    assert.ok(buttonByText(sheet, 'View all conversations'))
    assert.ok(buttonByText(sheet, 'Needs attention 1'))
    assert.equal(document.querySelectorAll('[role="dialog"]').length, 1)
    assert.ok(!store.getNavSlice().rightOpen)
    await act(async () => {
      delete members[1]
      store.updateLive(s => ({ ...s, pluginDocs: { [`${pluginId}/directory`]: { ...directory, revision: 2 } } }))
    })
    assert.ok(!document.querySelector('.helmx-mobile-sheet') && !host.querySelector('.project-title-trigger'))
    assert.deepEqual(targets, [])
  })
})

test('the project sheet shows three live issues and routes to the requesting descendant without loading details', async () => {
  onTestFinished(mockMatchMedia(q => q.includes('max-width'), { innerWidth: 375 }).restore)
  const { store, targets, reads, members } = mobileOverview()
  // The host keeps an AskDock selection only while its destination is open.
  stubStoreActions(store, { openTarget(target, opts) {
    targets.push([target, opts])
    const primaryTarget = typeof target === 'string' ? resolveTargetString(target, []) : target
    assert.ok(primaryTarget)
    store.patchNav({ primaryTarget })
  } })
  const question = makeAsk({ conversationId: 5, kind: 'question', title: 'Clarifying Questions',
    inputSchema: { type: 'object', properties: { q1: { type: 'string', title: 'Include private notes?' } } } })
  const approval = makeAsk({ conversationId: 3, id: 'db', title: 'Allow database changes?' })
  Object.assign(members, { 7: 'alpha', 9: 'alpha', 10: 'alpha' })
  store.updateLive(s => ({ ...s, conversations: [
    conversations[0]!, makeConversation(2, { title: 'Export', updatedAt: 90 }),
    makeConversation(3, { title: 'Migration', updatedAt: 80, pendingAskCount: 1 }),
    makeConversation(4, { title: 'Outside', updatedAt: 999, status: 'error' }),
    makeConversation(5, { parentConversationId: 2, pendingAskCount: 1, updatedAt: 40 }),
    makeConversation(6, { parentConversationId: 2, status: 'blocked', updatedAt: 50 }),
    makeConversation(7, { title: 'Tests', updatedAt: 10, ownedBy: 'helmx' }),
    makeConversation(8, { parentConversationId: 7, updatedAt: 70, status: 'error', lastError: 'Device unavailable' }),
    makeConversation(9, { title: 'Older', updatedAt: 60, status: 'error' }),
    makeConversation(10, { title: 'Archived', updatedAt: 999, status: 'blocked', tags: ['helmx:archived'] }),
  ], pendingAsks: [question, approval], pluginDocs: { [`${pluginId}/directory`]: {
    ...directory, revision: 2,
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
    assert.deepEqual(reads, ['current'])
    const old = buttonByText(list(), 'Answer')
    await act(async () => store.updateLive(s => ({ ...s, pendingAsks: [{ ...question, id: 'replacement' }, approval] })))
    assert.ok(!old.isConnected)
    await actClick(buttonByText(list(), 'Answer'))
    assert.ok(!document.querySelector('.helmx-mobile-sheet'))
    assert.deepEqual(targets.at(-1), ['conversation:5', undefined])
    assert.deepEqual(store.getNavSlice().requestedAsk, { conversationId: 5, id: 'replacement' })
    await actClick(overview)
    await act(async () => store.updateLive(s => ({ ...s, pendingAsks: [approval], conversations: s.conversations.filter(c => c.parentConversationId !== 2) })))
    assert.deepEqual(rows(), ['3', '7', '9'])
    assert.doesNotMatch(list().textContent!, /Include private notes/)
    await actClick(buttonByText(list(), /Device unavailable/))
    assert.deepEqual(targets.at(-1), ['conversation:8', undefined])
    await actClick(overview)
    await actClick(buttonByText(list(), 'Review approval'))
    assert.deepEqual(targets.at(-1), ['conversation:3', undefined])
    assert.deepEqual(store.getNavSlice().requestedAsk, { conversationId: 3, id: 'db' })
  })
})

test('more menu binds membership changes to its own conversation and confirms a move after menu dismissal', async () => {
  const { store, calls, refreshed } = setup()
  await withStoreRoot(store, <><ConversationPane conversationId={1}/><ConversationPane conversationId={2} isSplit/></>, async ({ host }) => {
    const [, split] = host.querySelectorAll<HTMLElement>('.conversation-topbar')
    await openMenu(split!)
    const move = menuItem('Move to another project')!
    await act(async () => move.focus())
    await actKey(move, 'Enter')
    assert.ok(!document.querySelector('[role="menu"]'))
    const picker = mustQuery<HTMLElement>(document.body, '[role="dialog"]')
    assert.doesNotMatch(picker.textContent!, /Alpha|Legacy/)
    await actClick(button('Beta'))
    const moveReview = mustQuery(document.body, '[role="alertdialog"]')
    assert.match(moveReview.textContent!, /entire history.*instructions and memory.*profile, model, node and working directory.*#2 Review.*Alpha.*Beta/)
    await actClick(button('Cancel'))
    assert.equal(calls.length, 0)
    await actClick(button('Beta'))
    await actClick(buttonByText(mustQuery(document.body, '[role="alertdialog"]'), 'Move'))
    await waitForCondition(() => !document.querySelector('[role="dialog"], [role="alertdialog"]'))
    await waitForCondition(() => document.activeElement === more(split!))
    assert.deepEqual(refreshed, [`${pluginId}/directory`])
    assert.deepEqual(calls, [
      ['move', { projectId: 'beta', conversationId: 2, fromProjectId: 'alpha' }, 2],
    ])
  })
})

const resources = 'screen:builtin:projects/projects?projectId=alpha'
const allConversations = 'overview?scope=groups%3Abuiltin%3Aprojects%2Fdirectory%2Falpha&fixed=1'

async function checkMembershipMenu(root: ParentNode) {
  await openMenu(root)
  assert.ok(menuItem('Move to another project'))
  for (const label of ['View all conversations', 'Project conversation details']) assert.ok(!menuItem(label), label)
  await actKey(mustQuery(document.body, '[role="menu"]'), 'Escape')
  await waitForCondition(() => document.activeElement === more(root))
}

test('main and split conversation menus leave navigation to their project titles', async () => {
  const { store } = setup()
  await withStoreRoot(store, <><ConversationPane conversationId={1}/><ConversationPane conversationId={2} isSplit/></>, async ({ host }) => {
    const [primary, split] = host.querySelectorAll<HTMLElement>('.conversation-topbar')
    await checkMembershipMenu(primary!)
    await checkMembershipMenu(split!)
  })
})

test('mobile split opens project destinations from the sheet in the requesting pane', async () => {
  onTestFinished(mockMatchMedia(q => q.includes('max-width'), { innerWidth: 390 }).restore)
  const { store, targets, members } = mobileOverview()
  store.actions.openRightConversation(2)
  await withStoreRoot(store, <ConversationPane conversationId={2} isSplit/>, async ({ host }) => {
    await checkMembershipMenu(host)
    const title = mustQuery(host, '.project-title-trigger')
    await actClick(title)
    await actClick(button('View all conversations'))
    await actClick(title)
    await actClick(mustQuery(document.body, '.helmx-mobile-sheet [aria-label="Project settings"]'))
    await actClick(title)
    await actClick(mustQuery(document.body, '.helmx-mobile-sheet [aria-label="Project conversation details"]'))
    assert.ok(!document.querySelector('.helmx-mobile-sheet'))
    assert.deepEqual(targets, [allConversations, resources, `${resources}&dialog=conversation-2`].map(target => [target, { split: true }]))
  })
})

test('desktop preview links the overview from the title and keeps details in its menu', async () => {
  const { store, targets } = setup()
  onTestFinished(store.retainConversationDetail(3))
  await withStoreRoot(store, <MarkdownView text="[Inspect](conversation:3)" />, async ({ host }) => {
    for (const label of ['View all conversations', 'Project conversation details']) {
      await actClick(mustQuery(host, 'a'))
      const preview = mustQuery(document.body, '.conversation-preview')
      const title = mustQuery<HTMLElement>(preview, '.project-title-trigger')
      assert.equal(title.title, 'Alpha · View all conversations')
      if (label === 'View all conversations') await actClick(title)
      else {
        await openMenu(preview)
        assert.ok(!menuItem('View all conversations') && menuItem('Move to another project'))
        await clickMenuItem(menuItem(label))
      }
      assert.ok(!preview.isConnected)
    }
    assert.deepEqual(targets, [allConversations, `${resources}&dialog=conversation-3`].map(target => [target, { split: true }]))
  })
})

test('mobile preview exposes the complete overview and dismisses both sheets when leaving', async () => {
  onTestFinished(mockMatchMedia(q => q.includes('max-width'), { innerWidth: 390 }).restore)
  const { store, targets, members } = mobileOverview()
  await withStoreRoot(store, <MarkdownView text="[Inspect](conversation:3)" />, async ({ host }) => {
    await actClick(mustQuery(host, 'a'))
    const preview = mustQuery(document.body, '.conversation-preview')
    await checkMembershipMenu(preview)
    await actClick(mustQuery(preview, '.project-title-trigger'))
    assert.ok(button('View all conversations'))
    await actClick(mustQuery(document.body, '.helmx-mobile-sheet [aria-label="Project conversation details"]'))
    assert.ok(!document.querySelector('[role="dialog"]'))
    assert.deepEqual(targets, [[`${resources}&dialog=conversation-3`, undefined]])
  })
})

test('row assignment distinguishes a project named New project and discards a stale move without losing search', async () => {
  const Header = client.ProjectHeader as ComponentType<ConversationHeaderSlotProps>
  const named = { id: 'new', label: 'New project' }
  const groups = [...directory.groups, named, ...[1, 2, 3, 4].map(n => ({ id: `p${n}`, label: `Project ${n}` }))]
  const h = createBuiltinHostHarness({ pluginId, conversations, docs: { directory: { ...directory, groups } } })
  let groupId = 'alpha'
  h.port.readGroupMemberships = async ({ conversationIds }) => ({ items: conversationIds.map(conversationId => ({ conversationId, status: 'known', groupId })) })
  let items: readonly ConversationMenuItem[] = []
  const register = (next: readonly ConversationMenuItem[]) => { items = next; return () => { items = [] } }
  const row = (id: number) => <Header conversation={conversations[id - 1]!} menuOnly menuOpen mobile={false} isSplit={false} registerMenuItems={register} />
  await h.withMount(row(1), async ({ rerender }) => {
    await act(async () => items.find(i => i.id === 'move')!.onSelect())
    const picker = mustQuery(document.body, '[role="dialog"]')
    const search = mustQuery<HTMLInputElement>(picker, 'input')
    await actType(search, 'New')
    const project = () => buttonByText(picker, /^New project\s*Project$/)
    assert.ok(project() !== buttonByText(picker, /^New project$/))
    await actClick(project())
    const review = () => mustQuery(document.body, '[role="alertdialog"]')
    assert.match(review().textContent!, /#1 Design.*Alpha.*New project/)
    await act(async () => {
      groupId = 'beta'
      h.publishDoc('directory', { ...directory, groups, revision: 2 })
    })
    assert.ok(!document.querySelector('[role="alertdialog"]'))
    assert.match(picker.textContent!, /Select again/)
    assert.equal(search.value, 'New')
    await actClick(project())
    assert.match(review().textContent!, /#1 Design.*Beta.*New project/)
    await rerender(row(2))
    assert.ok(!document.querySelector('[role="alertdialog"], [role="dialog"]'))
    assert.deepEqual(h.logs.actions, [])
    assert.deepEqual(h.logs.screens, [])
  })
})

test('loading, personal and disabled states keep the original title and clean up open project surfaces on mobile', async () => {
  onTestFinished(mockMatchMedia(query => /max-width|coarse/.test(query), { innerWidth: 360 }).restore)
  const { store, calls, targets, members } = setup(true)
  await withStoreRoot(store, <ConversationPane conversationId={4}/>, async ({ host }) => {
    const prefix = () => host.querySelector<HTMLButtonElement>('.project-title-trigger')
    assert.ok(!prefix())
    await openMenu(host)
    assert.ok(menuItem('Loading projects…')?.hasAttribute('data-disabled'))
    const setDirectory = (data: ProjectDirectory) => act(async () => store.updateLive(s => ({ ...s, pluginDocs: { [`${pluginId}/directory`]: data } })))
    members[4] = 'beta'
    await setDirectory(directory)
    await waitForCondition(() => !!menuItem('Move to another project'))
    await clickMenuItem(menuItem('Move to another project'), more(host))
    const sheet = mustQuery(document.body, '.helmx-mobile-sheet')
    await actClick(buttonByText(sheet, 'Alpha'))
    const confirm = () => mustQuery(document.body, '[role="alertdialog"]')
    assert.match(confirm().textContent!, /entire history.*instructions and memory.*profile, model, node and working directory.*#4 Personal topic.*Alpha/)
    await actKey(confirm(), 'Escape')
    assert.deepEqual(calls, [])
    assert.equal(buttonByText(sheet, 'Alpha').getAttribute('aria-pressed'), 'true')
    await actClick(buttonByText(sheet, 'Alpha'))
    await actClick(buttonByText(confirm(), 'Move'))
    await waitForCondition(() => !document.querySelector('.helmx-mobile-sheet'))
    await flushMacrotask(0)
    assert.deepEqual(calls, [['move', { projectId: 'alpha', fromProjectId: 'beta', conversationId: 4 }, 4]])
    members[4] = 'alpha'
    await setDirectory({ ...directory, revision: 2 })
    const trigger = prefix()!
    trigger.focus()
    await actClick(trigger)
    assert.deepEqual(targets, [])
    await actKey(mustQuery(document.body, '.helmx-mobile-sheet'), 'Escape')
    await waitForCondition(() => document.activeElement === trigger)
    await openMenu(host, 'Move to another project')
    assert.ok(buttonByText(mustQuery(document.body, '.helmx-mobile-sheet'), 'Beta'))
    await act(async () => store.updateLive(s => ({ ...s, plugins: [], uiContributions: [] })))
    assert.ok(!prefix() && !document.querySelector('.helmx-mobile-sheet'))
    assert.equal(host.querySelector('.pane-title-btn')?.textContent, 'Personal topic')
    await openMenu(host)
    assert.ok(!menuItem('Move to another project'))
  })
})

const scope = { pluginId, id: 'alpha' }
function standby(onAction: () => unknown = () => ({ resources: [{ id: 'doc', kind: 'workspace', nodeId: 'local', cwd: '/docs', name: 'Docs' }] })) {
  const Picker = client.ProjectComposer as ComponentType<ComposerScopePickerSlotProps>
  const h = createBuiltinHostHarness({ pluginId, docs: { directory }, onAction })
  const changes: unknown[] = []
  const setDraftScope: ComposerScopePickerSlotProps['setDraftScope'] = (scope, env) => changes.push([scope, env])
  const moves: unknown[] = []
  const draft: NonNullable<ComposerScopePickerSlotProps['carryDraft']> = {
    references: 2, files: 3, blocked: false, move: (scope, env) => moves.push([scope, env]),
  }
  const picker = (draftScope?: typeof scope, carryDraft?: ComposerScopePickerSlotProps['carryDraft']) =>
    <Picker setDraftScope={setDraftScope} draftScope={draftScope} carryDraft={carryDraft}/>
  return { h, changes, picker, draft, moves }
}

test('standby picker shows a text label, searches with the keyboard and creates a project', async () => {
  const { h, changes, picker } = standby()
  await h.withMount(picker(), async ({ container }) => {
    const trigger = buttonByText(container, 'Beta')
    await actClick(trigger)
    const search = mustQuery<HTMLInputElement>(document.body, '[role="combobox"]')
    assert.ok(document.activeElement === search)
    assert.doesNotMatch(document.body.textContent!, /Move draft/)
    assert.deepEqual([...document.querySelectorAll('[role="option"]')].map(row => row.textContent), ['Alpha', 'New project', 'Docslocal', 'Use project defaults'])
    await actKey(search, 'ArrowDown')
    assert.equal(document.getElementById(search.getAttribute('aria-activedescendant')!)?.textContent, 'New project')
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
    assert.deepEqual(changes, [[scope, undefined]])
    await actClick(trigger)
    await actClick(button('New project'))
    assert.deepEqual(h.logs.screens, ['screen:builtin:projects/projects?dialog=create'])
  })
})

test('scoped standby offers another project, working directories, project defaults and an explicit workspace', async () => {
  const { h, changes, picker } = standby()
  await h.withMount(picker(scope), async ({ container }) => {
    const trigger = buttonByText(container, 'Alpha')
    assert.equal(h.logs.actions.length, 0)
    await actClick(trigger)
    const search = mustQuery<HTMLInputElement>(document.body, '[role="combobox"]')
    await actType(search, '/docs')
    await actKey(search, 'Enter')
    for (const label of ['Use project defaults', 'Beta']) {
      await actClick(trigger)
      await actClick(button(label))
    }
    assert.deepEqual(changes, [[scope, { workspaceId: 'doc', nodeId: 'local', cwd: '/docs' }], [scope, undefined], [{ pluginId, id: 'beta' }, undefined]])
  })
})

const moveDraft = 'Move draft to another project'
const draftReview = () => mustQuery<HTMLElement>(document.body, '[role="alertdialog"]')

test('standby keeps ordinary switches isolated and moves a personal draft only after reviewing the destination', async () => {
  const { h, picker, changes, draft, moves } = standby()
  await h.withMount(picker(undefined, draft), async ({ container }) => {
    const trigger = buttonByText(container, 'Beta')
    const target = [scope, { nodeId: 'build', cwd: '/src' }]
    await actClick(trigger)
    await actClick(button('Alpha'))
    assert.deepEqual(changes, [[scope, undefined]])
    await actClick(trigger)
    await actClick(button(moveDraft))
    const search = mustQuery<HTMLInputElement>(document.body, '[role="combobox"]')
    await actType(search, 'alp')
    await actKey(search, 'Enter')
    assert.match(draftReview().textContent!, /resources and access permissions.*Beta.*Alpha.*build · \/src.*References2.*Attachments3/)
    await actClick(buttonByText(draftReview(), 'Cancel'))
    assert.ok(!document.querySelector('[role="alertdialog"]'))
    assert.equal(search.value, 'alp')
    await waitForCondition(() => document.activeElement === search)
    assert.deepEqual(moves, [])
    await actClick(button('Alpha'))
    await actClick(buttonByText(draftReview(), 'Move draft'))
    assert.deepEqual(moves, [target])
    assert.deepEqual(changes, [[scope, undefined]])
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  })
})

test('mobile draft move lists only other active projects, reviews system defaults and lets the user go back', async () => {
  onTestFinished(mockMatchMedia(query => /max-width|coarse/.test(query), { innerWidth: 375 }).restore)
  const { h, picker, changes, draft, moves } = standby()
  await h.withMount(picker(scope, { ...draft, references: 0, files: 0 }), async ({ container }) => {
    await actClick(buttonByText(container, 'Alpha'))
    const sheet = mustQuery<HTMLElement>(document.body, '.helmx-mobile-sheet')
    await actClick(buttonByText(sheet, moveDraft))
    assert.deepEqual([...sheet.querySelectorAll('[role="option"]')].map(row => row.textContent), ['Beta'])
    await actClick(buttonByText(sheet, 'Back'))
    assert.ok(buttonByText(sheet, 'Use project defaults'))
    await actClick(buttonByText(sheet, moveDraft))
    await actClick(buttonByText(sheet, 'Beta'))
    assert.match(draftReview().textContent!, /FromAlpha.*To projectBeta.*System default.*References0.*Attachments0/)
    await actKey(draftReview(), 'Escape')
    assert.deepEqual(moves, [])
    assert.ok(sheet.isConnected)
    await actClick(buttonByText(sheet, 'Beta'))
    await actClick(buttonByText(draftReview(), 'Move draft'))
    assert.deepEqual(moves, [[{ pluginId, id: 'beta' }, { nodeId: undefined, cwd: undefined }]])
    assert.deepEqual(changes, [])
    assert.ok(!sheet.isConnected)
  })
})

test('a draft with bound data explains why it cannot move and still allows isolated project switches', async () => {
  const { h, picker, changes, draft, moves } = standby()
  await h.withMount(picker(scope, { ...draft, blocked: true }), async ({ container }) => {
    await actClick(buttonByText(container, 'Alpha'))
    assert.ok(button(moveDraft).disabled)
    assert.match(document.body.textContent!, /references tied to a project or environment.*plugin metadata.*uploaded attachments.*leaves the draft here/)
    await actClick(button('Beta'))
    assert.deepEqual(moves, [])
    assert.deepEqual(changes, [[{ pluginId, id: 'beta' }, undefined]])
  })
})

test('a changed destination, file count or host restriction invalidates the draft review', async () => {
  const { h, picker, changes, draft, moves } = standby()
  await h.withMount(picker(undefined, draft), async ({ container, rerender }) => {
    await actClick(buttonByText(container, 'Beta'))
    await actClick(button(moveDraft))
    await actClick(button('Alpha'))
    assert.match(draftReview().textContent!, /\/src/)
    await act(async () => h.publishDoc('directory', { ...directory, revision: 2, groups: [{ ...alpha, cwd: '/changed' }, { id: 'beta', label: 'Beta' }] }))
    assert.ok(!document.querySelector('[role="alertdialog"]'))
    assert.match(document.body.textContent!, /Select again/)
    await actClick(button('Alpha'))
    assert.match(draftReview().textContent!, /\/changed/)
    await rerender(picker(undefined, { ...draft, files: 4 }))
    assert.ok(!document.querySelector('[role="alertdialog"]'))
    await actClick(button('Alpha'))
    assert.match(draftReview().textContent!, /Attachments4/)
    await rerender(picker(undefined, { ...draft, blocked: true }))
    assert.ok(!document.querySelector('[role="alertdialog"], [role="option"]'))
    assert.match(document.body.textContent!, /uploaded attachments/)
    await rerender(picker())
    assert.doesNotMatch(document.body.textContent!, /Move draft|uploaded attachments/)
    await rerender(picker(undefined, draft))
    assert.ok(button('New project') && button(moveDraft))
    assert.deepEqual(moves, [])
    assert.deepEqual(changes, [])
  })
})

test('removing a destination in the confirmation click batch cannot move the draft', async () => {
  const { h, picker, changes, draft, moves } = standby()
  await h.withMount(picker(undefined, draft), async ({ container }) => {
    await actClick(buttonByText(container, 'Beta'))
    await actClick(button(moveDraft))
    await actClick(button('Alpha'))
    const confirm = buttonByText(draftReview(), 'Move draft')
    await act(async () => {
      h.publishDoc('directory', { ...directory, revision: 2, groups: [...directory.groups.filter(g => g.id !== 'alpha'), { id: 'gamma', label: 'Gamma' }] })
      confirm.click()
    })
    assert.match(document.body.textContent!, /Select again/)
    assert.ok(!document.querySelector('[role="alertdialog"]'))
    assert.deepEqual(moves, [])
    assert.deepEqual(changes, [])
  })
})

test('mobile project sheet returns focus on Escape and preserves the destination editor focus after switching', async () => {
  onTestFinished(mockMatchMedia(query => /max-width|coarse/.test(query), { innerWidth: 375 }).restore)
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
    assert.deepEqual(changes, [[{ pluginId, id: 'beta' }, undefined]])
    editor.focus()
    await flushMacrotask()
    assert.ok(document.activeElement === editor)
  })
})

test('only the default project suppresses switching until another active project exists', async () => {
  const { h, picker, changes } = standby()
  await h.withMount(picker(), async ({ container }) => {
    await act(async () => h.publishDoc('directory', { ...directory, revision: 2, groups: directory.groups.filter(g => g.id !== 'alpha') }))
    assert.ok(!container.querySelector('.project-composer-trigger'))
    await act(async () => h.publishDoc('directory', { ...directory, revision: 3 }))
    await actClick(buttonByText(container, 'Beta'))
    await actClick(button('Alpha'))
    assert.deepEqual(changes, [[scope, undefined]])
  })
})

test('archived or missing scopes allow returning to the default project without loading stale directories', async () => {
  const { h, picker, changes } = standby()
  await h.withMount(picker({ pluginId, id: 'old' }), async ({ container, rerender }) => {
    await actClick(buttonByText(container, 'Archived · Legacy'))
    await actClick(button('Beta'))
    await rerender(picker({ pluginId, id: 'deleted' }))
    await actClick(buttonByText(container, 'Project unavailable'))
    await actClick(button('Beta'))
    assert.deepEqual(changes, Array(2).fill([{ pluginId, id: 'beta' }, undefined]))
    assert.equal(h.logs.actions.length, 0)
  })
})

test('standby can retry missing directory data and choose project defaults for a project with no workspaces', async () => {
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
    await actClick(button('Use project defaults'))
    assert.deepEqual(changes, [[scope, undefined]])
  })
})

test('archiving a project while the picker is open discards late workspace results and keeps other projects selectable', async () => {
  const request = deferred<unknown>()
  const { h, picker, changes } = standby(() => request.promise)
  await h.withMount(picker(scope), async ({ container }) => {
    await actClick(buttonByText(container, 'Alpha'))
    assert.equal(h.logs.actions.length, 1)
    const archived = { ...directory, revision: 2, groups: directory.groups.map(g => g === alpha ? { ...alpha, archived: true } : g) }
    await act(async () => h.publishDoc('directory', archived))
    await act(async () => request.resolve({ resources: [{ kind: 'workspace', id: 'late', name: 'Stale', cwd: '/late', nodeId: 'local' }] }))
    assert.equal(buttonByText(container, 'Archived · Alpha').getAttribute('aria-expanded'), 'true')
    assert.deepEqual([...document.querySelectorAll('[role="option"]')].map(row => row.textContent), ['Beta', 'New project'])
    await actClick(button('Beta'))
    assert.deepEqual(changes, [[{ pluginId, id: 'beta' }, undefined]])
  })
})

test('mobile project shortcuts count the same roots as the scoped overview and navigate with their filters', async () => {
  onTestFinished(mockMatchMedia(query => /max-width|coarse/.test(query), { innerWidth: 375 }).restore)
  const { store, targets, members } = mobileOverview()
  Object.assign(members, { 8: 'alpha', 9: 'alpha', 10: 'alpha', 11: 'alpha', 12: 'alpha' })
  store.updateLive(s => ({ ...s, conversations: [
    ...conversations.map(c => c.id === 3 ? { ...c, status: 'blocked' as const, doing: 'The invoice rules need clarification' } : c),
    makeConversation(5, { parentConversationId: 2, status: 'blocked' }),
    makeConversation(6, { parentConversationId: 2, status: 'working' }), makeConversation(7, { parentConversationId: 4, status: 'blocked' }),
    makeConversation(8, { status: 'working', tags: ['helmx:archived'] }), makeConversation(9, { status: 'working', ownedBy: 'helmx' }),
    makeConversation(10, { status: 'done', unread: true }), makeConversation(11, { status: 'done', unread: true, ownedBy: 'helmx' }),
    makeConversation(12, { status: 'done', unread: true, tags: ['helmx:archived'] }),
  ], pluginDocs: { [`${pluginId}/directory`]: { ...directory, revision: 2 } } }))
  await withStoreRoot(store, <ConversationPane conversationId={1}/>, async ({ host }) => {
    const overview = mustQuery<HTMLButtonElement>(host, '.project-title-trigger')
    const sheet = () => mustQuery<HTMLElement>(document.body, '.helmx-mobile-sheet')
    assert.equal(overview.querySelector('.project-attention-count')?.textContent, '2')
    await actClick(overview)
    assert.match(sheet().textContent!, /The invoice rules need clarification/)
    assert.doesNotMatch(sheet().textContent!, /Answer|Review approval/)
    const invoice = () => mustQuery(sheet(), '[data-conversation-id="3"]')
    const oldReview = buttonByText(invoice(), 'Review')
    await act(async () => store.updateLive(s => ({ ...s,
      conversations: [...s.conversations, makeConversation(13, { parentConversationId: 3, pendingAskCount: 1 })],
      pendingAsks: [makeAsk({ conversationId: 13, kind: 'approval', title: 'Confirm invoice' })],
    })))
    assert.ok(!oldReview.isConnected && buttonByText(sheet(), 'Review approval'))
    assert.doesNotMatch(sheet().textContent!, /The invoice rules/)
    await act(async () => store.updateLive(s => ({ ...s, conversations: s.conversations.filter(c => c.id !== 13), pendingAsks: [] })))
    assert.match(sheet().textContent!, /The invoice rules need clarification/)
    await actClick(buttonByText(invoice(), 'Review'))
    assert.deepEqual(targets.pop(), ['conversation:3', undefined])
    await actClick(overview)
    assert.match(sheet().textContent!, /Needs attention 2.*Completed 1.*Running 1/)
    await actClick(buttonByText(sheet(), 'Needs attention 2'))
    assert.ok(!document.querySelector('.helmx-mobile-sheet'))
    await actClick(overview)
    await actClick(buttonByText(sheet(), 'Completed 1'))
    assert.ok(!document.querySelector('.helmx-mobile-sheet'))
    await actClick(overview)
    await act(async () => store.updateLive(s => ({ ...s,
      conversations: s.conversations.map(c => c.status === 'blocked' ? { ...c, status: 'idle', doing: undefined } : c),
    })))
    assert.ok(buttonByText(sheet(), 'Needs attention 0'))
    assert.doesNotMatch(sheet().textContent!, /The invoice rules need clarification/)
    await actClick(buttonByText(sheet(), 'Running 2'))
    assert.ok(!document.querySelector('.helmx-mobile-sheet'))
    const url = 'overview?scope=groups%3Abuiltin%3Aprojects%2Fdirectory%2Falpha&fixed=1&bucket='
    assert.deepEqual(targets, [[url + 'needs_attention&source=all', undefined], [url + 'unread_done&source=all', undefined], [url + 'running&source=all', undefined]])
  })
})
