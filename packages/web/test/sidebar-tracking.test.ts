import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, createElement } from 'react'
import { test } from 'vitest'
import { OVERVIEW_CARD_META_SLOT, type HelmxEventFrame } from '@helmx/protocol/browser'
import { applyEventFrame, applySnapshot } from '../src/lib/live-state.js'
import { useConversationGrouping } from '../src/overview/use-conversation-grouping.js'
import { useConversationTracking } from '../src/overview/use-conversation-tracking.js'
import { ensureHappyDom } from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import { cardById, groupDirectoryFixture, withOverview } from './helpers/overview-harness.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()

test('conversation groups consume declared tracking docs once per provider and drops disabled providers', async t => {
  const plugin = makePlugin({ id: 'ext:tasks' })
  const other = makePlugin({ id: 'ext:issues' })
  const slot = (pluginId: string, id: string) => ({ pluginId, surface: 'plugin.slot', spec: {
    id, target: OVERVIEW_CARD_META_SLOT, trackingDoc: 'index', client: { module: 'index.tsx', export: 'Badge' },
  } })
  const ui = [slot(plugin.id, 'badge'), slot(plugin.id, 'another')]
  const requests: string[] = []
  const store = makeTestStore({
    authenticated: true,
    actionOverrides: { ensurePluginDoc: async (id, name) => { requests.push(`${id}/${name}`) } },
  })
  store.updateLive(prev => applySnapshot(prev, {
    bootId: 'test', seq: 0, conversations: [], pendingAsks: [], plugins: [plugin, other], ui: [...ui, slot(other.id, 'badge')],
    pluginDocs: [{ pluginId: other.id, name: 'index', value: { byConversation: { 1: 'resolved', 2: 'open' } } }],
  }))
  const { mountStoreRoot } = await import('./helpers/host-store.js')
  let tracking: ReturnType<typeof useConversationTracking>['tracking'] = new Map()
  let attention = new Set<number>()
  function Probe() {
    const { directories } = useConversationGrouping('status')
    const result = useConversationTracking(directories)
    tracking = result.tracking
    attention = result.attention
    return null
  }
  const mounted = await mountStoreRoot(store, createElement(Probe))
  t.onTestFinished(mounted.unmount)
  const apply = (event: HelmxEventFrame['event']) => act(() => store.updateLive(prev => applyEventFrame(prev, { seq: prev.seq + 1, event })))
  const update = (value: unknown, name = 'index') => apply({ type: 'plugin.doc.updated', doc: { pluginId: plugin.id, name, value } })
  assert.deepEqual(requests, ['ext:tasks/index'])
  assert.deepEqual([...tracking], [[1, 'resolved'], [2, 'open']])
  update({ byConversation: { 1: 'open', 2: 'resolved', 3: 'resolved', '04': 'open', 0: 'open', 5: 'wrong' }, attentionScopes: { 1: [null], 2: [null], 3: [null], 5: [null] } })
  assert.deepEqual([...attention], [1])
  assert.deepEqual([...tracking], [[1, 'open'], [2, 'open'], [3, 'resolved']])
  const before = tracking
  update({ byConversation: { 4: 'open' } }, 'unrelated')
  assert.ok(tracking === before)
  update({ byConversation: { 3: 'open' }, attentionScopes: { 3: [null] } })
  assert.deepEqual(tracking, new Map([[1, 'resolved'], [2, 'open'], [3, 'open']]))
  assert.deepEqual([...attention], [3])
  apply({ type: 'plugin.changed', plugin: { ...plugin, enabled: false }, ui: [] })
  update({ byConversation: { 3: 'open' }, attentionScopes: { 3: [null] } })
  assert.deepEqual([...tracking], [[1, 'resolved'], [2, 'open']])
  assert.equal(attention.size, 0)
  apply({ type: 'plugin.changed', plugin, ui })
  assert.deepEqual(requests, ['ext:tasks/index', 'ext:tasks/index'])
  update({ byConversation: { 3: 'resolved' } })
  assert.equal(tracking.get(3), 'resolved')
})

test('attention matches the scope owner and live membership, including reactivation and moves', async t => {
  const groups = groupDirectoryFixture()
  const owner = groups.plugins[0]!
  const tasks = makePlugin({ id: 'ext:tasks', clientHashes: { 'index.tsx': 'seeded' } })
  const { seedPluginClientModule, resetPluginClientCache } = await import('../src/lib/plugin-client.js')
  seedPluginClientModule(tasks.id, 'index.tsx', { Badge: () => null })
  t.onTestFinished(resetPluginClientCache)
  const group = { pluginId: owner.id, id: 'a' }
  const ids = [1, 2, 3, 4, 5, 6, 7, 8]
  const unread = new Set([1, 4, 6, 7, 8])
  const roster = { ...groups.pluginDocs['demo:teams/roster'], byConversation: Object.fromEntries(ids.map(id => [id, 'a'])) }
  const index = {
    byConversation: Object.fromEntries(ids.map(id => [id, 'open'])),
    attentionScopes: { 1: [null, group], 2: [{ ...group, pluginId: 'other' }], 3: [{ ...group, id: 'b' }], 4: [null], 5: [{}], 6: [group], 7: [group], 8: [group] },
  }
  const params = { fixed: '1', scope: 'groups:demo:teams/roster/a', bucket: 'needs_attention' }
  const store = makeTestStore({ primaryTarget: { kind: 'overview', params } })
  store.updateLive(prev => applySnapshot(prev, {
    bootId: 'test', seq: 0, conversations: ids.map(id => makeConversation(id, { status: 'done', unread: unread.has(id) })), pendingAsks: [], plugins: [tasks, owner],
    pluginDocs: [{ pluginId: owner.id, name: 'roster', value: roster }, { pluginId: tasks.id, name: 'index', value: index }],
    ui: [...groups.uiContributions, { pluginId: tasks.id, surface: 'plugin.slot', spec: {
      id: 'badge', target: OVERVIEW_CARD_META_SLOT, trackingDoc: 'index', client: { module: 'index.tsx', export: 'Badge' },
    } }],
  }))
  const apply = (event: HelmxEventFrame['event']) => act(() => store.updateLive(prev => applyEventFrame(prev, { seq: prev.seq + 1, event })))
  const update = (value: unknown) => apply({ type: 'plugin.doc.updated', doc: { pluginId: owner.id, name: 'roster', value } })
  await withOverview(store, async ({ container }) => {
    const visible = () => ids.filter(id => cardById(container, id))
    assert.deepEqual(visible(), [1, 6, 7, 8])
    const count = (name: string) => [...container.querySelectorAll('.segmented-control-btn')]
      .find(b => b.textContent?.startsWith(name))?.textContent?.match(/\d+$/)?.[0]
    assert.equal(count('Needs attention'), '4')
    assert.equal(count('Unread'), '1')
    const resume = (status: 'working' | 'done') => apply({ type: 'conversation.upsert', conversation: makeConversation(1, { status, unread: true }) })
    resume('working')
    assert.deepEqual(visible(), [6, 7, 8])
    assert.equal(count('Running'), '1')
    resume('done')
    assert.deepEqual(visible(), [1, 6, 7, 8])
    assert.equal(cardById(container, 1)?.querySelector('.overview-card-attention')?.textContent, 'Needs attention')
    update({ ...roster, byConversation: { 3: 'b', 4: 'a' } })
    assert.deepEqual(visible(), [])
    await act(async () => store.actions.openTarget({ kind: 'overview', params: { bucket: 'needs_attention' } }))
    assert.deepEqual(visible(), [1, 3, 4])
    apply({ type: 'plugin.changed', plugin: { ...owner, enabled: false }, ui: [] })
    assert.deepEqual(visible(), [1, 4])
    apply({ type: 'plugin.changed', plugin: owner, ui: groups.uiContributions })
    update(roster)
    assert.deepEqual(visible(), [1, 4, 6, 7, 8])
    apply({ type: 'plugin.changed', plugin: { ...tasks, enabled: false }, ui: [] })
    assert.deepEqual(visible(), [])
  })
})
