import assert from 'node:assert/strict'
import { test } from 'vitest'
import { CONVERSATION_TRACKING_LOOKUP_LIMIT, type ConversationTrackingDoc } from '@helmx/protocol'
import { COLLABORATION_PLUGIN_ID as pluginId, type FollowUps } from '../src/collaboration/contracts.js'
import { registerTracking, TRACKING_DOC } from '../src/collaboration/tracking.js'
import { assertRejectsCode, makeConversationSummary, MemorySessionDocStore, openPluginHostHarness } from './helpers/plugin-test-env.js'

async function setup(t: Parameters<typeof openPluginHostHarness>[0]) {
  let follow!: FollowUps
  let revision = 0
  const { host } = await openPluginHostHarness(t, {
    plugins: [{ id: pluginId, definePlugin(ctx) { follow = registerTracking(ctx, () => { revision++ }) } }],
    seedConversations: [makeConversationSummary({ id: 1, status: 'working' }), makeConversationSummary({ id: 2, ownedBy: 'helmx' }),
      makeConversationSummary({ id: 3, parentConversationId: 1 })],
  })
  const act = (action: string, input: object, conversationId?: number) => host.invokeAction(pluginId, action, input, { conversationId })
  return { host, act, follow, revision: () => revision, read: (id: number) => host.getPublicSessionDoc(pluginId, 'tracking', id).value }
}

test('tracking is independent of execution, scoped to top-level conversations and shared with dispatch', async t => {
  const h = await setup(t)
  const open = { conversationId: 1, tracking: 'open' }
  const resolved = { conversationId: 2, tracking: 'resolved' }
  assert.equal(h.read(1), null)
  assert.deepEqual(await h.act('track', open), open)
  await h.follow.set(1, 'open')
  assert.equal(h.revision(), 1)
  assert.equal(h.follow.get(1), 'open')
  assert.deepEqual(await h.act('tracking', {}, 1), open)
  await h.follow.set(2, 'resolved')
  assert.equal(h.read(2), 'resolved')
  assert.deepEqual(await h.act('tracking', { conversationId: 2 }, 1), resolved)
  assert.deepEqual(await h.act('list_tracking', { limit: 1, offset: 1 }), { total: 2, items: [resolved] })
  assert.deepEqual(await h.act('list_tracking', { tracking: 'open' }), { total: 1, items: [open] })
  await h.act('track', { conversationId: 1, tracking: null })
  assert.equal(h.read(1), null)
  assert.equal(h.follow.get(1), undefined)
  assert.equal(h.revision(), 3)
  assert.deepEqual(await h.act('list_tracking', {}), { total: 1, items: [resolved] })
  assert.deepEqual(await h.act('tracking_by_ids', { conversationIds: [2, 999, 3, 1, 2] }), {
    items: [resolved, { conversationId: 1, tracking: null }],
  })
  await h.follow.set(1, 'open')
  await h.act('track', open)
  await h.follow.set(1, null)
  assert.equal(h.read(1), 'open')
  for (const action of h.host.listActions().filter(a => a.pluginId === pluginId)) {
    assert.equal(action.visibility, 'public')
    assert.equal(action.readOnly === true, action.id !== 'track')
    assert.equal(action.idempotent === true, action.id !== 'track')
  }
})

test('invalid inputs, child conversations and missing conversations cannot change tracking', async t => {
  const h = await setup(t)
  for (const input of [{ conversationId: 1 }, { conversationId: 1, tracking: 'working' }, { conversationId: 0, tracking: null },
    { conversationId: 1, tracking: 'open', projectId: 'a' }]) {
    await assertRejectsCode(() => h.act('track', input), 'validation_error')
  }
  await assertRejectsCode(() => h.act('track', { conversationId: 3, tracking: 'resolved' }), 'conversation_scope_violation')
  await assertRejectsCode(() => h.act('tracking', {}, 3), 'conversation_scope_violation')
  for (const conversationIds of [[], [0], Array(CONVERSATION_TRACKING_LOOKUP_LIMIT + 1).fill(1)]) {
    await assertRejectsCode(() => h.act('tracking_by_ids', { conversationIds }), 'validation_error')
  }
  await assertRejectsCode(() => h.follow.set(999, 'open'), 'not_found')
  assert.equal(h.follow.get(999), undefined)
  assert.equal(h.revision(), 0)
})

for (const { count, oldBytes } of [
  { count: 1_000, oldBytes: 30_020 },
  { count: 10_000, oldBytes: 300_020 },
  { count: 69_904, oldBytes: 2_097_140 },
  { count: 69_905, oldBytes: 2_097_170 },
]) test(`resolved history of ${count} records stays out of public documents (previously ${oldBytes} bytes)`, async t => {
  const sessionDocs = new MemorySessionDocStore()
  const firstId = 1_000_000_000_000_000
  const seedConversations = Array.from({ length: count }, (_, index) => {
    const id = firstId + index
    sessionDocs.put(pluginId, 'tracking', id, '"resolved"')
    return makeConversationSummary({ id })
  })
  const legacy = { byConversation: Object.fromEntries(seedConversations.map(({ id }) => [id, 'resolved'])) }
  assert.equal(Buffer.byteLength(JSON.stringify(legacy)), oldBytes)
  const { host } = await openPluginHostHarness(t, {
    sessionDocs, seedConversations,
    plugins: [{ id: pluginId, definePlugin(ctx) { registerTracking(ctx, () => {}) } }],
  })
  const index = () => host.listPublicDocs().find(doc => doc.pluginId === pluginId && doc.name === TRACKING_DOC)?.value as ConversationTrackingDoc
  assert.deepEqual(index().byConversation, {})
  assert.equal(Buffer.byteLength(JSON.stringify(index())), 149)
  const lastId = firstId + count - 1
  const invoke = (action: string, input: object) => host.invokeAction(pluginId, action, input)
  assert.deepEqual(await invoke('list_tracking', { limit: 1, offset: count - 1, tracking: 'resolved' }), {
    total: count, items: [{ conversationId: lastId, tracking: 'resolved' }],
  })
  assert.deepEqual(await invoke('tracking_by_ids', { conversationIds: [lastId] }), { items: [{ conversationId: lastId, tracking: 'resolved' }] })
  await invoke('track', { conversationId: lastId, tracking: 'open' })
  assert.deepEqual(index().byConversation, { [lastId]: 'open' })
  await invoke('track', { conversationId: lastId, tracking: null })
  assert.deepEqual(index().byConversation, {})
  assert.deepEqual(await invoke('tracking_by_ids', { conversationIds: [lastId] }), { items: [{ conversationId: lastId, tracking: null }] })
})
