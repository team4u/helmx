import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { PluginDefinition } from '@helmx/protocol'
import { COLLABORATION_PLUGIN_ID as pluginId } from '../src/collaboration/contracts.js'
import { registerTracking } from '../src/collaboration/tracking.js'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID } from '../src/projects.js'
import { openMinimalRuntime, useTempDir } from './helpers/plugin-test-env.js'

test('follow-ups survive project moves, project deletion and restart, then cascade even while disabled', async t => {
  const dataDir = await useTempDir(t, 'helmx-collaboration-tracking-')
  const plugin: PluginDefinition = { id: pluginId, definePlugin(ctx) { registerTracking(ctx, () => {}) } }
  const first = await openMinimalRuntime([plugin, createProjectsPlugin()], { t, dataDir })
  const { plugins, conversations } = first.kernel
  const { id: conversationId } = await conversations.createConversation({})
  const projects = (action: string, input: object) => plugins.invokeAction(PROJECTS_PLUGIN_ID, action, input) as Promise<{ id: string }>
  const track = (tracking: string | null) => plugins.invokeAction(pluginId, 'track', { conversationId, tracking })
  const read = () => plugins.getPublicSessionDoc(pluginId, 'tracking', conversationId).value
  await track('open')
  const a = await projects('create', { name: 'A' })
  const b = await projects('create', { name: 'B' })
  await projects('attach', { conversationId, projectId: a.id })
  await projects('attach', { conversationId, projectId: b.id, fromProjectId: a.id })
  assert.equal(read(), 'open')
  await track('resolved')
  await projects('delete', { projectId: b.id })
  assert.equal(read(), 'resolved')
  await track(null)
  assert.equal(first.kernel.sessionDocStore.get(pluginId, 'tracking', conversationId), undefined)
  await track('open')
  await first.close()

  const { kernel } = await openMinimalRuntime([plugin], { t, dataDir })
  assert.equal(kernel.plugins.getPublicSessionDoc(pluginId, 'tracking', conversationId).value, 'open')
  await kernel.plugins.disable(pluginId)
  assert.ok(!kernel.plugins.listActions().some(a => a.pluginId === pluginId))
  await kernel.conversations.deleteConversation(conversationId)
  assert.equal(kernel.sessionDocStore.get(pluginId, 'tracking', conversationId), undefined)
  await kernel.plugins.enable(pluginId)
  assert.deepEqual(await kernel.plugins.invokeAction(pluginId, 'list_tracking', {}), { total: 0, items: [] })
})
