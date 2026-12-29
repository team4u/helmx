import assert from 'node:assert/strict'
import { test } from 'vitest'
import { OVERVIEW_CARD_META_SLOT, type ConversationTrackingDoc } from '@helmx/protocol'
import { COLLABORATION_PLUGIN_ID as pluginId, createCollaborationPlugin } from '../src/collaboration.js'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID } from '../src/projects.js'
import { openMinimalRuntime, useTempDir } from './helpers/plugin-test-env.js'

test('follow-ups survive project moves, project deletion and restart, then cascade even while disabled', async t => {
  const dataDir = await useTempDir(t, 'helmx-collaboration-tracking-')
  const plugin = createCollaborationPlugin()
  const first = await openMinimalRuntime([plugin, createProjectsPlugin()], { t, dataDir })
  const { plugins, conversations } = first.kernel
  const manifest = plugins.getManifest(pluginId)
  const name = manifest.ui.find(item => item.surface === 'plugin.slot' && item.spec.target === OVERVIEW_CARD_META_SLOT)?.spec.trackingDoc
  assert.ok(typeof name === 'string')
  assert.deepEqual(manifest.docs.find(doc => doc.name === name), { name, kind: 'doc', public: true, durable: false })
  const { id: conversationId } = await conversations.createConversation({})
  const projects = (action: string, input: object) => plugins.invokeAction(PROJECTS_PLUGIN_ID, action, input) as Promise<{ id: string }>
  const track = (tracking: string | null) => plugins.invokeAction(pluginId, 'track', { conversationId, tracking })
  const read = () => plugins.getPublicSessionDoc(pluginId, 'tracking', conversationId).value
  const firstIndex = () => plugins.getPublicDoc(pluginId, name).value as ConversationTrackingDoc
  await track('open')
  const a = await projects('create', { name: 'A' })
  const b = await projects('create', { name: 'B' })
  await projects('attach', { conversationId, projectId: a.id })
  await projects('attach', { conversationId, projectId: b.id, fromProjectId: a.id })
  assert.equal(read(), 'open')
  assert.deepEqual(firstIndex().byConversation, { [conversationId]: 'open' })
  const marked = await first.kernel.queryConversationTrees({ groupBy: 'status', q: `#${conversationId}` })
  assert.deepEqual(marked.groups.map(group => group.key), ['bucket:idle'])
  assert.equal(marked.page?.rows[0]?.tracking, 'open')
  const opened = firstIndex().history!
  assert.equal(opened.revision, 1)
  await track('resolved')
  await projects('delete', { projectId: b.id })
  assert.equal(read(), 'resolved')
  assert.deepEqual(firstIndex().byConversation, {})
  assert.equal(firstIndex().history?.revision, 2)
  const resolved = await first.kernel.queryConversationTrees({ groupBy: 'status', q: `#${conversationId}` })
  assert.equal(resolved.coverage.tracking, 'public')
  assert.deepEqual(resolved.groups.map(group => group.key), ['bucket:idle'])
  assert.equal(resolved.page?.rows[0]?.tracking, 'resolved')
  await track(null)
  assert.deepEqual(firstIndex().byConversation, {})
  assert.equal(firstIndex().history?.revision, 3)
  const cleared = await first.kernel.queryConversationTrees({ groupBy: 'status', q: `#${conversationId}` })
  assert.equal(cleared.page?.rows[0]?.tracking, undefined)
  assert.deepEqual(cleared.groups.map(group => group.key), ['bucket:idle'])
  assert.equal(first.kernel.sessionDocStore.get(pluginId, 'tracking', conversationId), undefined)
  await track('open')
  await first.close()

  const { kernel } = await openMinimalRuntime([plugin], { t, dataDir })
  assert.equal(kernel.plugins.getPublicSessionDoc(pluginId, 'tracking', conversationId).value, 'open')
  const index = () => kernel.plugins.getPublicDoc(pluginId, name).value as ConversationTrackingDoc
  assert.deepEqual(index().byConversation, { [conversationId]: 'open' })
  assert.notEqual(index().history?.generation, opened.generation)
  const other = await kernel.conversations.createConversation({})
  await kernel.plugins.invokeAction(pluginId, 'track', { conversationId: other.id, tracking: 'resolved' })
  assert.deepEqual(index().byConversation, { [conversationId]: 'open' })
  const beforeDisable = index().history?.generation
  await kernel.plugins.disable(pluginId)
  assert.throws(index, { code: 'plugin_doc_not_found' })
  assert.ok(!kernel.plugins.listUi().some(item => item.pluginId === pluginId))
  assert.ok(!kernel.plugins.listActions().some(a => a.pluginId === pluginId))
  await kernel.conversations.deleteConversation(conversationId)
  assert.equal(kernel.sessionDocStore.get(pluginId, 'tracking', conversationId), undefined)
  await kernel.plugins.enable(pluginId)
  assert.deepEqual(index().byConversation, {})
  assert.notEqual(index().history?.generation, beforeDisable)
  assert.deepEqual(await kernel.plugins.invokeAction(pluginId, 'tracking_by_ids', { conversationIds: [conversationId, other.id] }), {
    items: [{ conversationId: other.id, tracking: 'resolved' }],
  })
  await kernel.conversations.deleteConversation(other.id)
  assert.deepEqual(index().byConversation, {})
  assert.deepEqual(await kernel.plugins.invokeAction(pluginId, 'list_tracking', {}), { total: 0, items: [] })
})
