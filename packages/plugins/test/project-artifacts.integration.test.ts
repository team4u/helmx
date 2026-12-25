import assert from 'node:assert/strict'
import { test } from 'vitest'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID } from '../src/projects.js'
import type { ProjectArtifactPage } from '../src/projects/artifacts.js'
import type { Project } from '../src/projects/contracts.js'
import { openMinimalRuntime } from './helpers/plugin-test-env.js'

test('stored uploads from human input and write have distinct, navigable origins and follow project moves', async t => {
  const { kernel, faux } = await openMinimalRuntime([createProjectsPlugin()], { t })
  const { plugins, conversations } = kernel
  const act = <T>(id: string, input: object) => plugins.invokeAction(PROJECTS_PLUGIN_ID, id, input) as Promise<T>
  const first = await act<Project>('create', { name: 'Alpha' })
  const second = await act<Project>('create', { name: 'Beta' })
  const { id } = await conversations.createConversation({ title: 'Design' })
  await act('attach', { projectId: first.id, conversationId: id })
  const upload = await kernel.artifacts.writeUploaded(id, { name: 'input.txt', bytes: Buffer.from('source') })
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('write', { path: 'result.md', content: 'Result', artifact: true })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('Done.'),
  ])
  await conversations.submitInput(id, 'Write a result.', { origin: 'human', attachments: [upload.id] })
  await conversations.waitForIdle(id)
  const query = (projectId: string) => act<ProjectArtifactPage>('artifacts', { projectId })
  const page = await query(first.id)
  assert.equal(page.total, 2)
  for (const item of page.items) {
    const human = item.artifact.id === upload.id
    assert.equal(item.artifact.kind, 'upload')
    assert.equal(item.source, human ? 'user' : 'generated')
    assert.ok(item.entryId)
    const entry = await conversations.getConversationEntry(item.artifact.conversationId, item.entryId)
    assert.equal(entry.kind, human ? 'helmx.input' : 'pi.tool-result')
    assert.ok(JSON.stringify(entry).includes(item.artifact.id))
  }
  await act('attach', { projectId: second.id, conversationId: id, fromProjectId: first.id })
  assert.deepEqual(await query(first.id), { total: 0, items: [] })
  assert.deepEqual(await query(second.id), page)
  await conversations.deleteConversation(id)
  assert.deepEqual(await query(second.id), { total: 0, items: [] })
})
