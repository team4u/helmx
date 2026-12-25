import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { act, type ComponentType } from 'react'
import { afterEach, beforeAll, test } from 'vitest'
import { CONVERSATION_HEADER_SLOT, OVERVIEW_CARD_META_SLOT } from '@helmx/protocol/browser'
import { PluginSlot } from '@helmx/plugin-client'
import { ConversationPane } from '../src/conversation/ConversationPane.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { createBuiltinHostHarness, mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { actClick, buttonByText, ensureHappyDom, mustQuery, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { clickMenuItem } from './helpers/dom-interactions.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'
import { importCompiledPluginClient } from './helpers/plugin-namespace.js'

ensureHappyDom()
const pluginId = 'builtin:collaboration'
const module = 'tracking.tsx'
const conversations = [makeConversation(1, { status: 'working' }), makeConversation(2)]
let client: Record<string, unknown>
beforeAll(async () => {
  mountSharedPluginNamespaces({ realHooks: true })
  client = await importCompiledPluginClient(pluginId, fileURLToPath(new URL('../../plugins/src/collaboration/client', import.meta.url)), module)
})
afterEach(() => { resetPluginClientCache(); resetHappyDom() })

function setup() {
  const calls: unknown[] = []
  const listeners = new Map<() => void, number>()
  let snapshot = { connected: true, hasValue: false, deleted: false, value: null as string | null }
  const store = makeTestStore({
    conversations, conversationDetails: Object.fromEntries(conversations.map(c => [c.id, { ...c, entries: [] }])),
    plugins: [makePlugin({ id: pluginId, clientHashes: { [module]: 'seeded' } })], pluginDocs: { [`${pluginId}/revision`]: { revision: 1 } },
    uiContributions: [
      { pluginId, surface: 'plugin.slot', spec: { id: 'follow-up-menu', target: CONVERSATION_HEADER_SLOT, scope: { topLevelOnly: true }, client: { module, export: 'TrackingHeader' } } },
      { pluginId, surface: 'plugin.slot', spec: { id: 'follow-up-badge', target: OVERVIEW_CARD_META_SLOT, scope: { topLevelOnly: true }, client: { module, export: 'TrackingBadge' } } },
    ],
    actionOverrides: {
      invokePluginAction: async (plugin, action, input, id) => {
        assert.equal(plugin, pluginId)
        calls.push([action, input, id])
        if (action === 'dispatches') return { total: 0, dispatches: [] }
        return input
      },
      subscribeSessionDoc: (key, listener) => {
        assert.equal(key.docName, 'tracking')
        listeners.set(listener, key.conversationId)
        return () => { listeners.delete(listener) }
      },
      getSessionDocState: () => snapshot,
    },
  })
  seedPluginClientModule(pluginId, module, client)
  const update = async (value: string | null) => {
    snapshot = { ...snapshot, hasValue: true, value }
    await act(async () => { for (const listener of listeners.keys()) listener() })
  }
  const disable = () => act(async () => store.updateLive(s => ({ ...s, plugins: [], uiContributions: [] })))
  return { store, calls, listeners, update, disable }
}
const menuItem = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent === text)
async function openMenu(root: ParentNode) {
  const trigger = mustQuery<HTMLButtonElement>(root, '.pane-more-menu button')
  await act(async () => { trigger.focus(); trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
  await waitForCondition(() => !!menuItem('Request history'))
}

test('the top-level menu subscribes only while open, targets its own pane and removes both contributions on disable', async () => {
  const h = setup()
  await withStoreRoot(h.store, <><ConversationPane conversationId={1}/><ConversationPane conversationId={2} isSplit/></>, async ({ host }) => {
    const split = host.querySelectorAll<HTMLElement>('.conversation-topbar')[1]!
    assert.equal(h.listeners.size, 0)
    await openMenu(split)
    assert.deepEqual([...h.listeners.values()], [2])
    assert.ok(menuItem('Loading follow-up…')?.hasAttribute('data-disabled'))
    for (const [value, label] of [[null, 'Follow up'], ['open', 'Mark resolved'], ['resolved', 'Reopen'], ['open', 'Stop following']] as const) {
      await h.update(value)
      await clickMenuItem(menuItem(label))
      assert.equal(h.listeners.size, 0)
      await openMenu(split)
    }
    assert.deepEqual(h.calls, ['open', 'resolved', 'open', null].map(tracking => ['track', { conversationId: 2, tracking }, 2]))
    await h.disable()
    assert.equal(h.listeners.size, 0)
    assert.ok(!menuItem('Request history') && !menuItem('Mark resolved') && menuItem('New topic (/new)'))
  })
})

test('history opens after menu dismissal for ordinary conversations and closes on disable', async () => {
  const h = setup()
  await withStoreRoot(h.store, <ConversationPane conversationId={2}/>, async ({ host }) => {
    await openMenu(host)
    assert.deepEqual(h.calls, [])
    await actClick(menuItem('Request history'))
    assert.ok(!document.querySelector('[role="menu"]'))
    assert.match(mustQuery(document.body, '[role="dialog"]').textContent!, /Received.*No requests.*Sent.*No requests/)
    assert.deepEqual(h.calls, [
      ['dispatches', { targetConversationId: 2, limit: 10, offset: 0 }, 2],
      ['dispatches', { sourceConversationId: 2, limit: 10, offset: 0 }, 2],
    ])
    await h.disable()
    assert.ok(!document.querySelector('[role="dialog"]'))
  })
})

test('overview follows the root session document without controls or execution-state changes', async () => {
  const h = setup()
  await withStoreRoot(h.store, <PluginSlot ownerPluginId="builtin:overview" name={OVERVIEW_CARD_META_SLOT} conversationId={1}
    slotProps={{ rootConversation: conversations[0], memberIds: [1, 2] }} />, async ({ host }) => {
    await h.update('open')
    assert.deepEqual([...h.listeners.values()], [1])
    assert.match(host.textContent!, /Following/)
    await h.update('resolved')
    assert.match(host.textContent!, /Resolved/)
    assert.ok(!host.querySelector('button'))
    await h.update(null)
    assert.equal(host.textContent, '')
    await h.update('open')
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
