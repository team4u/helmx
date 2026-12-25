import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { act, type ComponentType } from 'react'
import { afterEach, beforeAll, test } from 'vitest'
import { COMPOSER_TOOLBAR_SLOT, CONVERSATION_HEADER_SLOT, type ComposerToolbarSlotProps } from '@helmx/protocol/browser'
import type { ProjectDirectory } from '../../plugins/src/projects/contracts.js'
import { ConversationPane } from '../src/conversation/ConversationPane.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { createBuiltinHostHarness, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { actClick, actKey, buttonByText, ensureHappyDom, flushMacrotask, mockMatchMedia, mustQuery, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { makeConversation, makePlugin, makeTestStore, stubStoreActions } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'
import { importCompiledPluginClient } from './helpers/plugin-namespace.js'

ensureHappyDom()
const pluginId = 'builtin:projects'
const module = 'composer.tsx'
const alpha = { id: 'alpha', label: 'Alpha', profileId: 'design', nodeId: 'build', cwd: '/src', mainConversationId: 1 }
const directory: ProjectDirectory = {
  revision: 1, groups: [alpha, { id: 'beta', label: 'Beta' }, { id: 'old', label: 'Archived', archived: true }],
  byConversation: { 1: 'alpha', 2: 'alpha', 3: 'alpha' },
}
const conversations = ['Design', 'Review', 'Recent notes', 'Unassigned'].map((title, i) => makeConversation(i + 1, { title }))
let client: Record<string, unknown>
beforeAll(async () => {
  mountSharedPluginNamespaces({ realHooks: true })
  client = await importCompiledPluginClient(pluginId, fileURLToPath(new URL('../../plugins/src/projects/client', import.meta.url)), module)
})
afterEach(() => { resetPluginClientCache(); resetHappyDom() })

function setup(loading = false) {
  const calls: unknown[] = [], targets: unknown[] = [], workbench: unknown[] = []
  const subscriptions = new Set<number>()
  const membership = { connected: true, hasValue: true, deleted: false, value: { projectId: 'alpha', tracking: 'open' } }
  const store = makeTestStore({
    profiles: [{ id: 'design' }], nodes: [{ id: 'build', kind: 'byom', online: true }],
    conversations, conversationDetails: Object.fromEntries(conversations.map(c => [c.id, { ...c, entries: [] }])),
    plugins: [makePlugin({ id: pluginId, clientHashes: { [module]: 'seeded' } })], pluginDocs: loading ? {} : { [`${pluginId}/directory`]: directory },
    uiContributions: [
      { pluginId, surface: 'plugin.slot', spec: { id: 'project-header', target: CONVERSATION_HEADER_SLOT, scope: { topLevelOnly: true }, client: { module, export: 'ProjectHeader' } } },
      { pluginId, surface: 'plugin.slot', spec: { id: 'project-picker', target: COMPOSER_TOOLBAR_SLOT, client: { module, export: 'ProjectComposer' } } },
    ],
    actionOverrides: {
      ensurePluginDoc: async () => undefined,
      openTarget: (target, opts) => { targets.push([target, opts]) },
      openRightWorkbench: opts => { workbench.push(opts) },
      invokePluginAction: async (_plugin, action, input, id) => { calls.push([action, input, id]); return {} },
      subscribeSessionDoc: key => { subscriptions.add(key.conversationId); return () => { subscriptions.delete(key.conversationId) } },
      getSessionDocState: () => membership,
    },
  })
  seedPluginClientModule(pluginId, module, client)
  return { store, calls, targets, workbench, subscriptions }
}
const button = (text: string | RegExp) => buttonByText(document.body, text)
const menuItem = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent === text)
const more = (root: ParentNode) => mustQuery<HTMLButtonElement>(root, '.pane-more-menu button')
async function openMenu(root: ParentNode) {
  const trigger = more(root)
  await act(async () => { trigger.focus(); trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
  await waitForCondition(() => !!menuItem('New topic (/new)'))
}

test('project breadcrumb keeps title details separate, sends links, scoped drafts and workbench to the originating pane', async () => {
  const { store, targets, workbench } = setup()
  await withStoreRoot(store, <><ConversationPane conversationId={1}/><ConversationPane conversationId={2} isSplit/></>, async ({ host }) => {
    const [primary, split] = host.querySelectorAll<HTMLElement>('.conversation-topbar')
    assert.ok(!host.querySelector('.project-composer-trigger'))
    assert.equal(primary!.querySelector('.project-title-trigger')?.getAttribute('aria-label'), 'Alpha · Main conversation')
    const trigger = mustQuery<HTMLButtonElement>(split!, '.project-title-trigger')
    assert.equal(trigger.getAttribute('aria-label'), 'Alpha')
    assert.equal(split!.querySelector('.pane-title-btn')?.textContent, 'Review')
    await actClick(trigger)
    assert.ok(document.querySelector('.helmx-popover-content') && !document.querySelector('.helmx-mobile-sheet'))
    assert.ok(button('Open main conversation') && button('Recent notes'))
    await actKey(button('New project conversation'), 'ArrowDown')
    assert.ok(document.activeElement === button('Open main conversation'))
    await actKey(document.activeElement, 'Escape')
    await waitForCondition(() => document.activeElement === trigger)
    for (const label of ['Open main conversation', 'View project', 'Resources and memory', 'Recent notes', 'Open in workbench', 'New project conversation']) {
      await actClick(trigger)
      await actClick(button(label))
    }
    assert.deepEqual(targets.slice(0, 4), ['conversation:1', 'screen:builtin:projects/projects?projectId=alpha', 'screen:builtin:projects/projects?projectId=alpha&tab=resources', 'conversation:3'].map(target => [target, { split: true }]))
    assert.deepEqual(workbench, [{ tab: 'plugin:builtin:projects/projects', conversationId: 2 }])
    assert.deepEqual(targets[4], [{ kind: 'agent', profileId: 'design', nodeId: 'build', cwd: '/src', draftScope: { pluginId, id: 'alpha' } }, { split: true }])
  })
})

test('header blocks new drafts on an offline project node and still allows opening a discussion', async () => {
  const { store, targets } = setup()
  store.updateLive(s => ({ ...s, nodes: s.nodes.map(node => ({ ...node, online: false })) }))
  await withStoreRoot(store, <ConversationPane conversationId={1}/>, async ({ host }) => {
    await actClick(mustQuery(host, '.project-title-trigger'))
    assert.ok(button(/New project conversation.*Offline · build/).disabled)
    await actClick(button('Review'))
    assert.deepEqual(targets, [['conversation:2', undefined]])
  })
})

test('more menu binds tracking and membership changes to its own conversation and confirms a move after menu dismissal', async () => {
  const { store, calls, subscriptions } = setup()
  await withStoreRoot(store, <><ConversationPane conversationId={1}/><ConversationPane conversationId={2} isSplit/></>, async ({ host }) => {
    const [primary, split] = host.querySelectorAll<HTMLElement>('.conversation-topbar')
    assert.equal(subscriptions.size, 0)
    await openMenu(split!)
    assert.deepEqual([...subscriptions], [2])
    await actClick(menuItem('Mark resolved'))
    assert.equal(subscriptions.size, 0)
    await openMenu(primary!)
    await actClick(menuItem('Unset main conversation'))
    await openMenu(split!)
    await actClick(menuItem('Set as main conversation'))
    await openMenu(split!)
    const move = menuItem('Move to another project')!
    await act(async () => move.focus())
    await actKey(move, 'Enter')
    assert.ok(!document.querySelector('[role="menu"]'))
    const picker = mustQuery<HTMLElement>(document.body, '[role="dialog"]')
    assert.doesNotMatch(picker.textContent!, /Alpha|Archived/)
    await actClick(button('Beta'))
    assert.match(mustQuery(document.body, '[role="alertdialog"]').textContent!, /entire history/)
    await actClick(button('Cancel'))
    assert.equal(calls.length, 3)
    await actClick(button('Beta'))
    await actClick(buttonByText(mustQuery(document.body, '[role="alertdialog"]'), 'Move'))
    await waitForCondition(() => !document.querySelector('[role="dialog"], [role="alertdialog"]'))
    await waitForCondition(() => document.activeElement === more(split!))
    await openMenu(split!)
    await actClick(menuItem('Remove from project'))
    assert.deepEqual(calls, [
      ['track', { projectId: 'alpha', conversationId: 2, tracking: 'resolved' }, 2],
      ['set_main', { projectId: 'alpha', conversationId: null }, 1],
      ['set_main', { projectId: 'alpha', conversationId: 2 }, 2],
      ['attach', { projectId: 'beta', conversationId: 2, fromProjectId: 'alpha' }, 2],
      ['detach', { projectId: 'alpha', conversationId: 2 }, 2],
    ])
  })
})

test('follow-up waits for the matching session document and disappears from an open menu on plugin disable', async () => {
  const { store, calls } = setup()
  const listeners = new Set<() => void>()
  let snapshot = { connected: true, hasValue: false, deleted: false, value: { projectId: '', tracking: '' } }
  stubStoreActions(store, {
    subscribeSessionDoc: (_key, listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    getSessionDocState: () => snapshot,
  })
  const update = async (projectId: string, tracking: string) => {
    snapshot = { ...snapshot, value: { projectId, tracking }, hasValue: true }
    await act(async () => { for (const listener of listeners) listener() })
  }
  await withStoreRoot(store, <ConversationPane conversationId={2}/>, async ({ host }) => {
    await openMenu(host)
    assert.ok(menuItem('Loading follow-up…')?.hasAttribute('data-disabled'))
    await update('beta', 'resolved')
    assert.ok(!menuItem('Reopen'))
    await update('alpha', 'resolved')
    await actClick(menuItem('Reopen'))
    assert.deepEqual(calls, [['track', { projectId: 'alpha', conversationId: 2, tracking: 'open' }, 2]])
    await openMenu(host)
    assert.ok(menuItem('Remove from project'))
    await act(async () => store.updateLive(s => ({ ...s, plugins: [], uiContributions: [] })))
    assert.equal(listeners.size, 0)
    assert.ok(!menuItem('Remove from project') && menuItem('New topic (/new)'))
  })
})

test('mobile project sheet returns focus on Escape and leaves the new draft editor focused after navigation', async () => {
  const viewport = mockMatchMedia(query => /max-width|coarse/.test(query), { innerWidth: 375 })
  try {
    const { store, targets } = setup()
    await withStoreRoot(store, <><ConversationPane conversationId={1}/><textarea aria-label="New draft"/></>, async ({ host }) => {
      const trigger = mustQuery<HTMLButtonElement>(host, '.project-title-trigger')
      const editor = mustQuery<HTMLTextAreaElement>(host, '[aria-label="New draft"]')
      await act(async () => trigger.focus())
      await actClick(trigger)
      await actKey(button('New project conversation'), 'Escape')
      await waitForCondition(() => document.activeElement === trigger)
      await actClick(trigger)
      await actClick(button('New project conversation'))
      assert.equal(targets.length, 1)
      // The destination mounts before Radix dispatches its deferred close autofocus event.
      editor.focus()
      await flushMacrotask()
      assert.ok(document.activeElement === editor)
    })
  } finally { viewport.restore() }
})

test('loading, unassigned and disabled states keep the original title and clean up open project surfaces on mobile', async () => {
  const viewport = mockMatchMedia(query => /max-width|coarse/.test(query), { innerWidth: 360 })
  try {
    const { store, calls } = setup(true)
    await withStoreRoot(store, <ConversationPane conversationId={4}/>, async ({ host }) => {
      const prefix = () => host.querySelector<HTMLButtonElement>('.project-title-trigger')
      assert.ok(!prefix())
      await openMenu(host)
      assert.ok(menuItem('Loading projects…')?.hasAttribute('data-disabled'))
      const setDirectory = (data: ProjectDirectory) => act(async () => store.updateLive(s => ({ ...s, pluginDocs: { [`${pluginId}/directory`]: data } })))
      await setDirectory(directory)
      assert.ok(!prefix() && !menuItem('Move to another project'))
      await actClick(menuItem('Link to project'))
      await actClick(buttonByText(mustQuery(document.body, '.helmx-mobile-sheet'), 'Alpha'))
      assert.deepEqual(calls, [['attach', { projectId: 'alpha', conversationId: 4 }, 4]])
      await setDirectory({ ...directory, byConversation: { ...directory.byConversation, 4: 'alpha' } })
      await actClick(prefix())
      const sheet = mustQuery<HTMLElement>(document.body, '.helmx-mobile-sheet')
      assert.match(sheet.textContent!, /Open main conversation/)
      assert.doesNotMatch(sheet.textContent!, /workbench|Move to another project/)
      await act(async () => store.updateLive(s => ({ ...s, plugins: [], uiContributions: [] })))
      assert.ok(!prefix() && !document.querySelector('.helmx-mobile-sheet'))
      assert.equal(host.querySelector('.pane-title-btn')?.textContent, 'Unassigned')
      await openMenu(host)
      assert.ok(!menuItem('Remove from project') && !menuItem('Link to project'))
    })
  } finally { viewport.restore() }
})

test('standby project picker selects project defaults, alternate working directories and profile defaults', async () => {
  const Picker = client.ProjectComposer as ComponentType<ComposerToolbarSlotProps>
  const h = createBuiltinHostHarness({ pluginId, onAction: () => ({ resources: [{ id: 'doc', kind: 'workspace', nodeId: 'local', cwd: '/docs', name: 'Docs' }] }) })
  h.port.getPluginDocValue = () => directory
  const changes: unknown[] = []
  const setDraftScope: ComposerToolbarSlotProps['setDraftScope'] = (scope, env) => changes.push([scope, env])
  const scope = { pluginId, id: 'alpha' }
  await h.withMount(<Picker setDraftScope={setDraftScope}/>, async ({ container, rerender }) => {
    await actClick(mustQuery(container, '.project-composer-trigger'))
    await actClick(button('Alpha'))
    await rerender(<Picker setDraftScope={setDraftScope} draftScope={scope}/>)
    for (const label of ['Docs', 'Use profile defaults', 'No project']) {
      await actClick(mustQuery(container, '.project-composer-trigger'))
      await actClick(button(label))
    }
    assert.deepEqual(changes, [[scope, { nodeId: 'build', cwd: '/src' }], [scope, { nodeId: 'local', cwd: '/docs' }],
      [scope, { nodeId: undefined, cwd: undefined }], [undefined, { nodeId: undefined, cwd: undefined }]])
  })
})
