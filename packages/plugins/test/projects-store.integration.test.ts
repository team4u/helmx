import assert from 'node:assert/strict'
import { test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { PluginDefinition } from '@helmx/protocol'
import {
  PROJECTS_PLUGIN_ID as pluginId, PROJECT_MEMBERSHIP_DOC, PROJECT_DIRECTORY_DOC, type ProjectDirectory, type Project,
} from '../src/projects/contracts.js'
import { createProjectStore } from '../src/projects/store.js'
import { assertRejectsCode, openMinimalRuntime, useTempDir, waitFor } from './helpers/plugin-test-env.js'

test('real first input, durable project and membership, disabled cascade and reactivation repair', async t => {
  const dataDir = await useTempDir(t, 'helmx-project-store-')
  const removed: number[] = []
  const plugin: PluginDefinition = {
    id: pluginId,
    definePlugin(ctx) {
      createProjectStore(ctx, {
        coordination: () => ({
          latest: () => undefined, instruction: () => undefined, pending: () => false,
          async removeProject() {}, async removeConversation(id) { removed.push(id) }, async reconcile() {},
        }),
        busy: () => false,
      })
    },
  }
  const first = await openMinimalRuntime([plugin], { t, dataDir })
  const { plugins, conversations } = first.kernel
  const { id } = await conversations.createConversation({})
  const project = await plugins.invokeAction(pluginId, 'create', { name: 'Durable' }) as Project
  const target = { projectId: project.id, conversationId: id }
  const meta = { [pluginId]: { scopeId: project.id } }
  first.faux.setResponses([fauxAssistantMessage('ok')])
  await conversations.submitInput(id, 'first', { meta })
  await conversations.waitForIdle(id)
  await plugins.invokeAction(pluginId, 'set_main', target)
  const membership = plugins.getPublicSessionDoc(pluginId, PROJECT_MEMBERSHIP_DOC, id).value
  assert.ok(membership)
  await first.close()
  const { kernel } = await openMinimalRuntime([plugin], { t, dataDir })
  const directory = () => kernel.plugins.getPublicDoc(pluginId, PROJECT_DIRECTORY_DOC).value as ProjectDirectory
  assert.deepEqual(directory().byConversation, { [id]: project.id })
  assert.equal(directory().groups[0]?.mainConversationId, id)
  assert.deepEqual(kernel.plugins.getPublicSessionDoc(pluginId, PROJECT_MEMBERSHIP_DOC, id).value, membership)
  await kernel.plugins.invokeAction(pluginId, 'detach', target)
  await assertRejectsCode(() => kernel.conversations.submitInput(id, 'late', { meta }), 'input_blocked')
  await kernel.plugins.invokeAction(pluginId, 'attach', target)
  await kernel.plugins.invokeAction(pluginId, 'set_main', target)
  await kernel.plugins.disable(pluginId)
  await kernel.conversations.deleteConversation(id)
  assert.equal(kernel.sessionDocStore.get(pluginId, PROJECT_MEMBERSHIP_DOC, id), undefined)
  await kernel.plugins.enable(pluginId)
  assert.deepEqual(directory().byConversation, {})
  assert.equal(directory().groups[0]?.mainConversationId, undefined)
  const next = await kernel.conversations.createConversation({})
  await kernel.plugins.invokeAction(pluginId, 'attach', { ...target, conversationId: next.id })
  await kernel.conversations.deleteConversation(next.id)
  await waitFor(() => removed.includes(next.id))
  assert.deepEqual(directory().byConversation, {})
})
