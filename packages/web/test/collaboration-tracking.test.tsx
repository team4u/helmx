import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { collaboration as pluginId, loadCollaborationClient, trackingSession, trackingTransitions } from './collaboration-fixture.js'
import { act, type ComponentType } from 'react'
import { afterEach, beforeAll, test } from 'vitest'
import { CONVERSATION_HEADER_SLOT, CONVERSATION_THREADS_SLOT, OVERVIEW_CARD_META_SLOT, type ConversationTreeQuery } from '@helmx/protocol/browser'
import { PluginSlot } from '@helmx/plugin-client'
import { ConversationOverview } from '../src/overview/ConversationOverview.js'
import { ConversationPane } from '../src/conversation/ConversationPane.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { createBuiltinHostHarness } from './helpers/builtin-clients.js'
import { actClick, buttonByText, ensureHappyDom, mustQuery, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { clickMenuItem } from './helpers/dom-interactions.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'
import { archiveQueryFixture, withOverviewStoreRoot } from './helpers/overview-harness.js'
import { withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'

ensureHappyDom()
const module = 'tracking.tsx'
const conversations = [makeConversation(1, { status: 'working' }), makeConversation(2, { profileId: 'author' })]
let client: Record<string, unknown>, threads: Record<string, unknown>
beforeAll(async () => {
  client = await loadCollaborationClient(module)
  threads = await loadCollaborationClient('topics.tsx')
})
afterEach(() => { resetPluginClientCache(); resetHappyDom() })

function setup(readTracking?: (ids: number[]) => Promise<unknown>) {
  const calls: unknown[] = []
  const { listeners, update, actions } = trackingSession()
  const store = makeTestStore({
    profiles: [{id: 'author'}], profilesLoaded: true, assetsLoaded: true,
    conversations, conversationDetails: Object.fromEntries(conversations.map(c => [c.id, { ...c, entries: [] }])),
    plugins: [makePlugin({ id: pluginId, clientHashes: { [module]: 'seeded' } })], pluginDocs: { [`${pluginId}/revision`]: { revision: 1 } },
    uiContributions: [
      { pluginId, surface: 'plugin.slot', spec: { id: 'follow-up-menu', target: CONVERSATION_HEADER_SLOT, scope: { topLevelOnly: true }, client: { module, export: 'TrackingHeader' } } },
      { pluginId, surface: 'plugin.slot', spec: { id: 'follow-up-badge', target: OVERVIEW_CARD_META_SLOT, trackingDoc: 'tracking-index', scope: { topLevelOnly: true }, client: { module, export: 'TrackingBadge' } } },
    ],
    actionOverrides: {
      invokePluginAction: async (plugin, action, input, id) => {
        assert.equal(plugin, pluginId)
        calls.push([action, input, id])
        if (action === 'discussion_source') return { conversationId: id, profileId: 'author', scope: null, reference: { provider: pluginId, id: '2', label: 'Two', target: 'conversation:2' } }
        if (action === 'work') return { total: 0, items: [], unavailable: [] }
        if (action === 'tracking_by_ids') return readTracking?.((input as { conversationIds: number[] }).conversationIds)
        return input
      },
      ...actions,
    },
  })
  seedPluginClientModule(pluginId, module, client)
  const disable = () => act(async () => store.updateLive(s => ({ ...s, plugins: [], uiContributions: [] })))
  return { store, calls, listeners, update, disable }
}
const menuItem = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent === text)
async function openMenu(root: ParentNode) {
  const trigger = mustQuery<HTMLButtonElement>(root, '.pane-more-menu button')
  await act(async () => { trigger.focus(); trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
  await waitForCondition(() => !!menuItem('Discuss separately'))
}

test('the top-level menu subscribes only while open, targets its own pane and removes both contributions on disable', async () => {
  const h = setup()
  await withStoreRoot(h.store, <><ConversationPane conversationId={1}/><ConversationPane conversationId={2} isSplit/></>, async ({ host }) => {
    const split = host.querySelectorAll<HTMLElement>('.conversation-topbar')[1]!
    assert.equal(h.listeners.size, 0)
    await openMenu(split)
    assert.deepEqual([...h.listeners.values()], [2])
    assert.ok(!menuItem('Work history'))
    assert.ok(menuItem('Loading follow-up…')?.hasAttribute('data-disabled'))
    await h.update('open')
    await h.update('open', false)
    assert.ok(menuItem('Mark resolved')?.hasAttribute('data-disabled'))
    assert.ok(menuItem('Stop following')?.hasAttribute('data-disabled'))
    for (const [value, label] of trackingTransitions) {
      await h.update(value)
      await clickMenuItem(menuItem(label))
      assert.equal(h.listeners.size, 0)
      await openMenu(split)
    }
    assert.deepEqual(h.calls, ['open', 'resolved', 'open', null].map(tracking => ['track', { conversationId: 2, tracking }, 2]))
    await h.disable()
    assert.equal(h.listeners.size, 0)
    assert.ok(!menuItem('Discuss separately') && !menuItem('Mark resolved') && menuItem('New topic (/new)'))
  })
})

function relatedStore(closed = false) {
  const calls: { action: string; input: unknown; id?: number }[] = []
  const work = { title: 'Archived review', workId: 'a'.repeat(32), sourceConversationId: 2, targetConversationId: 3, ownerConversationId: 2,
    phase: 'completed', next: 'none', operations: [], revision: 1, ownerVersion: 0, summary: 'Review complete', updatedAt: 120 }
  seedPluginClientModule(pluginId, 'topics.tsx', threads)
  const store = makeTestStore({
    conversations: [...conversations, makeConversation(3, { tags: ['helmx:archived'] })],
    conversationDetails: { 2: { ...conversations[1]!, entries: [] } }, rightTarget: { kind: 'conversation', conversationId: 2 },
    plugins: [makePlugin({ id: pluginId, clientHashes: { 'topics.tsx': 'seeded' } })],
    pluginDocs: { [`${pluginId}/revision`]: { generation: 'one', revision: 1, recent: [] }, [`${pluginId}/scope-directory`]: null,
      [`${pluginId}/tracking-index`]: { byConversation: {} } },
    uiContributions: [{ pluginId, surface: 'plugin.slot', spec: { id: 'threads', target: CONVERSATION_THREADS_SLOT,
      scope: { topLevelOnly: true }, client: { module: 'topics.tsx', export: 'TopicView' } } }],
    actionOverrides: { invokePluginAction: async (plugin, action, input, id) => {
      assert.equal(plugin, pluginId)
      calls.push({ action, input, id })
      if (action === 'topics') return { topics: [] }
      if (action === 'work') return { total: Number(closed), items: closed ? [work] : [], unavailable: [] }
      if (action === 'dispatches') return { total: 0, dispatches: [] }
      assert.fail(`Unexpected ${action}`)
    } },
  })
  return { store, calls }
}

for (const closed of [false, true]) test(`Related in a split pane opens history without cards or extra reads, closed work=${closed}`, async () => {
  const { store, calls } = relatedStore(closed)
  await withStoreRoot(store, <ConversationPane conversationId={2} isSplit />, async ({ host }) => {
    assert.ok(!calls.some(c => c.action === 'work'))
    await actClick(mustQuery(host, '.conversation-changes-trigger'))
    const related = mustQuery(document, '[role="dialog"]')
    assert.match(related.textContent!, /No related conversations/)
    const trigger = buttonByText(related, 'Work history')
    assert.equal(related.querySelectorAll('article').length, 0)
    const initial = calls.slice()
    assert.deepEqual(calls.filter(c => c.action === 'work'), [{ action: 'work', input: { conversationId: 2, includeClosed: true, limit: 100 }, id: 2 }])
    await actClick(trigger)
    const history = document.querySelectorAll<HTMLElement>('[role="dialog"]')[1]!
    assert.match(history.textContent!, closed ? /Archived review.*Completed/ : /No work found/)
    assert.deepEqual(calls, initial)
    await actClick(mustQuery(history, '[aria-label="Close"]'))
    assert.ok(related.isConnected && !history.isConnected)
    await actClick(trigger)
    await act(async () => store.updateLive(s => ({ ...s, plugins: [], uiContributions: [] })))
    assert.ok(!trigger.isConnected && related.isConnected)
    assert.equal(document.querySelectorAll('[role="dialog"]').length, 1)
    assert.deepEqual(calls, initial)
  })
})

test('overview follows the shared tracking projection without per-card subscriptions or controls', async () => {
  const h = setup()
  await withStoreRoot(h.store, <PluginSlot ownerPluginId="builtin:overview" name={OVERVIEW_CARD_META_SLOT} conversationId={1}
    slotProps={{ rootConversation: conversations[0], memberIds: [1, 2] }} />, async ({ host }) => {
    const project = (value: string | null) => act(async () => h.store.updateLive(live => ({ ...live, pluginDocs: {
      ...live.pluginDocs, [`${pluginId}/tracking-index`]: { byConversation: value ? { 1: value } : {} },
    } })))
    await project('open')
    assert.equal(h.listeners.size, 0)
    assert.match(host.textContent!, /Following/)
    await project('resolved')
    assert.match(host.textContent!, /Resolved/)
    assert.ok(!host.querySelector('button'))
    await project(null)
    assert.equal(host.textContent, '')
    await project('open')
    await h.disable()
    assert.equal(host.textContent, '')
    assert.equal(h.listeners.size, 0)
    assert.deepEqual(h.calls, [])
  })
})

test('embedded tracking controls save only after successful writes and clear either state with null', async () => {
  const Actions = client.TrackingActions as ComponentType<{ conversationId: number; tracking?: 'open' | 'resolved'; saved: () => void }>
  let saves = 0
  let fail = false
  const h = createBuiltinHostHarness({ pluginId, locale: 'zh-CN', onAction: () => { if (fail) throw new Error('write failed') } })
  const props = { conversationId: 2, saved: () => { saves++ } }
  await h.withMount(<Actions {...props} />, async ({ container, rerender }) => {
    await actClick(buttonByText(container, '跟进'))
    await rerender(<Actions {...props} tracking="open" />)
    await actClick(buttonByText(container, '标为已解决'))
    await actClick(buttonByText(container, '取消跟进'))
    await rerender(<Actions {...props} tracking="resolved" />)
    await actClick(buttonByText(container, '重新打开'))
    await actClick(buttonByText(container, '取消跟进'))
    assert.deepEqual(h.logs.actions, ['open', 'resolved', null, 'open', null].map(tracking => ({ pluginId, actionId: 'track', input: { conversationId: 2, tracking } })))
    fail = true
    await actClick(buttonByText(container, '重新打开'))
    assert.match(container.textContent!, /write failed/)
    assert.equal(saves, 5)
  })
})

test('the conversation menu opens a blank discussion without projects and reacts to directory availability', async () => {
  const h = setup()
  const key = `${pluginId}/scope-directory`
  const setBinding = (value: unknown) => act(async () => h.store.updateLive(live => ({ ...live, pluginDocs: {
    ...live.pluginDocs, [key]: value, 'test:groups/groups': { revision: 1, groups: [{ id: 'a', label: 'Alpha' }], byConversation: {} },
  } })))
  await setBinding(null)
  await withOverviewStoreRoot(h.store, <ConversationPane conversationId={2}/>, async ({ host }) => {
    await openMenu(host)
    await clickMenuItem(menuItem('Discuss separately'))
    const dialog = mustQuery(document.body, '[role="dialog"]')
    assert.equal(mustQuery<HTMLTextAreaElement>(dialog, 'textarea').value, '')
    assert.equal(dialog.querySelectorAll('[role="combobox"]').length, 1)
    await setBinding({ pluginId: 'test:groups', doc: 'groups' })
    assert.match(dialog.textContent!, /Independent/)
    await setBinding(null)
    assert.ok(!dialog.querySelector('[aria-label="Location"]'))
    assert.deepEqual(h.calls, [['discussion_source', { conversationId: 2, expectedScope: null }, 2]])
    await h.disable()
    assert.ok(!document.querySelector('[role="dialog"]'))
  })
})

test('cold overview cards show both tracking badges and offer retry after a history read fails', async () => {
  let reads = 0
  const h = setup(async ids => {
    assert.deepEqual(ids, [1, 2])
    if (++reads === 2) throw new Error('tracking temporarily unavailable')
    return { items: [{ conversationId: 1, tracking: 'open' }, { conversationId: 2, tracking: 'resolved' }] }
  })
  const { store } = h
  const key = `${pluginId}/tracking-index`
  const index = (revision: number) => ({ byConversation: { 1: 'open' },
    history: { sessionDoc: 'tracking', action: 'tracking_by_ids', generation: 'cold-test', revision } })
  store.actions.openTarget({ kind: 'overview', params: { group: 'node' } })
  store.updateLive(live => ({ ...live, conversations: [], pluginDocs: { ...live.pluginDocs, [key]: index(1) } }))
  const server = [makeConversation(1), makeConversation(2)]
  await withFetchJson({
    'POST /api/conversations/query': (call: RecordedFetchCall) => archiveQueryFixture(store, call.json as ConversationTreeQuery, server),
  }, () => withStoreRoot(store, <ConversationOverview />, async ({ host }) => {
    const badge = (id: number) => host.querySelector(`[data-conversation-id="${id}"] .overview-card-meta-slot`)?.textContent
    await waitForCondition(() => badge(1) === 'Following' && badge(2) === 'Resolved')
    assert.equal(store.getConversationWorkingSet().length, 0)
    await act(async () => store.updateLive(live => ({ ...live, pluginDocs: { ...live.pluginDocs, [key]: index(2) } })))
    await waitForCondition(() => host.textContent!.includes('Some follow-up statuses are unavailable.'))
    assert.equal(badge(1), 'Following')
    await actClick(buttonByText(host, 'Retry'))
    await waitForCondition(() => badge(2) === 'Resolved')
    assert.equal(reads, 3)
    assert.doesNotMatch(host.textContent!, /Some follow-up statuses are unavailable/)
  }, { tooltip: true }))
})

test('status headings suppress matching badges and the node view reads resolved metadata for loaded root IDs', async () => {
  let resolveOld!: (value: unknown) => void
  const old = new Promise(resolve => { resolveOld = resolve })
  let read = 0
  const h = setup(async ids => {
    assert.deepEqual(ids, [1, 2])
    read++
    if (read === 1) return { items: [{ conversationId: 1, tracking: 'open' }, { conversationId: 2, tracking: 'resolved' }] }
    if (read === 2) return old
    return { items: ids.map(conversationId => ({ conversationId, tracking: conversationId === 1 ? 'open' : null })) }
  })
  const { store } = h
  store.actions.openTarget({ kind: 'overview' })
  store.updateLive(live => ({ ...live, conversations: [makeConversation(1), makeConversation(2), makeConversation(3, { parentConversationId: 2 })],
    pluginDocs: { ...live.pluginDocs, [`${pluginId}/tracking-index`]: { byConversation: { 1: 'open', 2: 'resolved' } } },
  }))
  await withOverviewStoreRoot(store, <ConversationOverview />, async ({ host }) => {
    const card = (id: number) => mustQuery(host, `.overview-card[data-conversation-id="${id}"]`)
    assert.ok(host.querySelector('[data-section="bucket:resolved"] [data-conversation-id="2"]'))
    assert.ok(host.querySelector('[data-section="bucket:following"] [data-conversation-id="1"]'))
    assert.doesNotMatch(card(2).textContent!, /Resolved/)
    assert.doesNotMatch(card(1).textContent!, /Following/)
    await act(async () => store.actions.openTarget({ kind: 'overview', params: { group: 'node' } }))
    const publish = (revision: number) => act(async () => store.updateLive(live => ({ ...live, pluginDocs: {
      ...live.pluginDocs, [`${pluginId}/tracking-index`]: { byConversation: { 1: 'open' },
        history: { sessionDoc: 'tracking', action: 'tracking_by_ids', generation: 'history-test', revision } },
    } })))
    await publish(1)
    await waitForCondition(() => read === 1 && !!card(2).textContent?.includes('Resolved'))
    assert.match(card(1).textContent!, /Following/)
    const metadata = mustQuery(card(2), '.overview-card-context')
    assert.equal(metadata.textContent, 'Resolved')
    assert.equal(h.listeners.size, 0)
    await publish(2)
    await waitForCondition(() => read === 2)
    await publish(3)
    await waitForCondition(() => read === 3 && !card(2).textContent?.includes('Resolved'))
    await act(async () => { resolveOld({ items: [{ conversationId: 2, tracking: 'resolved' }] }) })
    assert.doesNotMatch(card(2).textContent!, /Resolved/)
    await h.disable()
    assert.doesNotMatch(card(2).textContent!, /Resolved/)
    assert.ok(card(2).querySelector('.overview-card-open'))
  }, { tooltip: true })
})
