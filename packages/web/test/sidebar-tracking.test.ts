import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, createElement } from 'react'
import { test } from 'vitest'
import { OVERVIEW_CARD_META_SLOT, type HelmxEventFrame } from '@helmx/protocol/browser'
import { applyEventFrame, applySnapshot } from '../src/lib/live-state.js'
import { useConversationGrouping } from '../src/overview/use-conversation-grouping.js'
import { useConversationTracking } from '../src/overview/use-conversation-tracking.js'
import { ensureHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import { archiveQueryFixture, cardById, groupDirectoryFixture, withOverview } from './helpers/overview-harness.js'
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
    const native = archiveQueryFixture(store, { scope: params.scope, bucket: 'needs_attention', limit: 1 })
    assert.equal(native.coverage.tracking, 'public')
    assert.equal(native.counts.needs_attention, 4)
    assert.equal(native.counts.unread_done, 1)
    assert.equal(native.page?.rows.length, 1)
    assert.ok(native.page?.nextCursor)
    assert.equal(native.page?.rows[0]?.trackedAttention, true)
    const resume = (status: 'working' | 'done') => apply({ type: 'conversation.upsert', conversation: makeConversation(1, { status, unread: true }) })
    await resume('working')
    assert.deepEqual(visible(), [6, 7, 8])
    assert.equal(count('Running'), '1')
    await resume('done')
    assert.deepEqual(visible(), [1, 6, 7, 8])
    const restored = cardById(container, 1)!
    assert.equal(restored.querySelector('.overview-card-status-slot [data-tone="blocked"]')?.getAttribute('aria-label'), 'Needs attention')
    assert.doesNotMatch(restored.textContent!, /Needs attention/)
    await update({ ...roster, byConversation: { 3: 'b', 4: 'a' } })
    assert.deepEqual(visible(), [])
    await act(async () => store.actions.openTarget({ kind: 'overview', params: { bucket: 'needs_attention' } }))
    assert.deepEqual(visible(), [1, 3, 4])
    await apply({ type: 'plugin.changed', plugin: { ...owner, enabled: false }, ui: [] })
    assert.deepEqual(visible(), [1, 4])
    await apply({ type: 'plugin.changed', plugin: owner, ui: groups.uiContributions })
    await update(roster)
    assert.deepEqual(visible(), [1, 4, 6, 7, 8])
    await apply({ type: 'plugin.changed', plugin: { ...tasks, enabled: false }, ui: [] })
    assert.deepEqual(visible(), [])
  })
})

test('sidebar, overview and global activity agree on scoped work blockers, unread reviews and inactive work', async t => {
  const { withStoreRoot } = await import('./helpers/host-store.js')
  const { Sidebar } = await import('../src/shell/Sidebar.js')
  const { useGlobalActivity } = await import('../src/shell/use-global-activity.js')
  const { useGlobalAttention } = await import('../src/shell/use-attention-indicator.js')
  const { seedPluginClientModule, resetPluginClientCache } = await import('../src/lib/plugin-client.js')
  seedPluginClientModule('tasks', 'index.tsx', { Badge: () => null })
  t.onTestFinished(resetPluginClientCache)
  const work = ['blocked', 'uncertain', 'review', 'blocked', 'waiting', 'blocked'].map((phase, i) => ({
    workId: `job-${i}`, title: `Job ${i}`, phase, updatedAt: 100, sourceConversationId: 7, targetConversationId: i + 1,
    ownerConversationId: 7, ...(i === 3 && { executionFailed: true, summary: 'Build failed' }), ...(i === 1 && { requiresUser: true, summary: 'Choose an owner' }), ...(i === 5 && { targetScope: { pluginId: 'other', id: 'missing' } }),
  }))
  const store = makeTestStore({ primaryTarget: { kind: 'overview' },
    plugins: [makePlugin({ id: 'tasks', clientHashes: { 'index.tsx': 'seeded' } })],
    uiContributions: [{ pluginId: 'tasks', surface: 'plugin.slot', spec: {
      id: 'badge', target: OVERVIEW_CARD_META_SLOT, trackingDoc: 'live', client: { module: 'index.tsx', export: 'Badge' },
    } }],
    conversations: Array.from({ length: 7 }, (_, i) => makeConversation(i + 1, i === 2 ? { status: 'working', quiet: true, unread: true }
      : i === 3 ? { status: 'working' } : {})),
    pluginDocs: { 'tasks/live': { byConversation: { 1: 'open', 3: 'open', 4: 'resolved' }, attentionScopes: { 1: [null] }, work,
      history: { sessionDoc: 'tracking', action: 'tracking_by_ids', generation: 'sidebar-history', revision: 1 } } },
    actionOverrides: { invokePluginAction: async (pluginId, actionId, input) => {
      assert.equal(pluginId, 'tasks')
      assert.equal(actionId, 'tracking_by_ids')
      const { conversationIds } = input as { conversationIds: number[] }
      assert.ok(conversationIds.every(id => id >= 1 && id <= 7))
      return { items: conversationIds.map(conversationId => ({ conversationId, tracking: conversationId === 7 ? 'resolved' : null })) }
    } },
  })
  const tones = ['blocked', 'blocked', 'done', 'failed', null, null]
  function Probe() {
    const activity = useGlobalActivity()
    const { indicator } = useGlobalAttention()
    return createElement('output', { title: activity.items.find(i => i.conversationId === 3)?.detail }, JSON.stringify([indicator.totalCount, activity.items.map(i => [i.conversationId, i.statusTone]).sort()]))
  }
  await withOverview(store, ({ container }) => {
    assert.match(cardById(container, 2)!.textContent!, /Choose an owner/)
    assert.match(cardById(container, 3)!.textContent!, /Awaiting review/)
    assert.deepEqual(work.map(({ targetConversationId: id }) => cardById(container, id)?.querySelector('.overview-card-status-slot [data-tone]')?.getAttribute('data-tone') ?? null), tones)
  })
  await withStoreRoot(store, createElement('div', null, createElement(Sidebar), createElement(Probe)), async ({ host }) => {
    assert.match(host.querySelector('[data-conversation-id="3"]')!.textContent!, /Awaiting review/)
    assert.equal(host.querySelector('output')!.title, 'Awaiting review')
    const summary = () => JSON.parse(host.querySelector('output')!.textContent!)
    assert.deepEqual(summary(), [4, [[1, 'blocked'], [2, 'blocked'], [3, 'done'], [4, 'failed']]])
    const { tabAttention } = await import('../src/overview/use-conversation-tracking.js')
    const { resolveConversationTabStatus } = await import('../src/shell/workspace-tabs-model.js')
    const tabTone = () => resolveConversationTabStatus(store.getState().summaryById.get(4), false, undefined, undefined, undefined, tabAttention(store.getState())).statusTone
    assert.equal(tabTone(), 'failed')
    assert.deepEqual(work.map(({ targetConversationId: id }) => host.querySelector(`[data-conversation-id="${id}"] .sidebar-status-slot [data-tone]`)?.getAttribute('data-tone') ?? null), tones)
    const resolved = () => host.querySelector('[data-conversation-id="7"] .sidebar-tracking')?.getAttribute('title')
    await waitForCondition(() => resolved() === 'Resolved')
    act(() => store.updateLive(s => ({ ...s, plugins: [] })))
    assert.equal(resolved(), undefined)
    assert.deepEqual(summary(), [2, [[3, 'done'], [4, 'working']]])
    assert.equal(tabTone(), 'working')
  }, { tooltip: true })
})
