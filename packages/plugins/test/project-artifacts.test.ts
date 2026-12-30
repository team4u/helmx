import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { HelmxError, type ArtifactMetadata, type ConversationEntry } from '@helmx/protocol'
import { registerConversationQueries } from '../src/collaboration/activity.js'
import type { ConversationArtifactPage } from '../src/collaboration/artifacts.js'
import { COLLABORATION_PLUGIN_ID } from '../src/collaboration/contracts.js'
import { registerProjectArtifacts, type ProjectArtifactPage } from '../src/projects/artifacts.js'
import { PROJECTS_PLUGIN_ID as pluginId } from '../src/projects/contracts.js'
import { assertRejectsCode, makeConversationSummary, openPluginHostHarness } from './helpers/plugin-test-env.js'

const file = (conversationId: number, id: string, createdAt = 1, kind: ArtifactMetadata['kind'] = 'upload'): ArtifactMetadata => ({
  conversationId, id, name: `${id}-SECRET.md`, size: 12, createdAt, kind, mimeType: 'text/markdown', path: `/private/${id}`,
})
async function fixture(t: TestContext) {
  const members = [1, 2]
  const project = { id: 'alpha', name: 'Demo', resources: [], createdAt: 1, updatedAt: 1 }
  const listCalls: number[] = [], detailCalls: number[] = []
  const files = new Map([
    [1, [file(1, 'input', 5), file(1, 'input', 5), file(1, 'spill', 8, 'spill'), file(1, 'SECRET', 9), file(5, 'foreign', 9)]],
    [2, [file(2, 'unlinked')]],
    [4, [file(4, 'report', 6), file(4, 'appendix', 6, 'registered')]],
    [5, [file(5, 'fork', 7)]],
  ])
  const entries = new Map<number, ConversationEntry[]>([
    [1, [{ kind: 'helmx.input', id: 11, data: { origin: 'human', text: 'Check', attachments: [{ id: 'input' }] } }]],
    [2, [{ kind: 'pi.assistant', id: 20, model: [{ role: 'assistant', content: '[wrong](artifact:unlinked-other)' }] }]],
    [4, [
      { kind: 'pi.tool-result', id: 40, model: [{ role: 'toolResult', toolName: 'write', details: { artifactId: 'report' } }] },
      { kind: 'pi.assistant', id: 41, model: [{ role: 'assistant', content: [{ type: 'text', text: '[A](artifact:appendix) [B](artifact:report)' }] }] },
    ]],
  ])
  const seed = [1, 2, 3, 4, 5].map(id => makeConversationSummary({ id, title: `Session ${id} SECRET`,
    ...(id === 3 ? { parentConversationId: 1 } : id === 4 ? { parentConversationId: 3 } : id === 5 ? { forkedFrom: { conversationId: 1 } } : {}),
  }))
  const state = { onRead: () => {}, older: false }
  const h = await openPluginHostHarness(t, {
    seedConversations: seed, redact: text => text.replaceAll('SECRET', '***'),
    backend: {
      async listArtifacts(id) { listCalls.push(id); return files.get(id) ?? [] },
      async readArtifact() { assert.fail('must never access file bytes') },
      async getConversationDetail(id, options) {
        assert.deepEqual(options, { limit: 60, view: 'full' })
        detailCalls.push(id)
        state.onRead()
        return { ...seed[id - 1]!, entries: entries.get(id) ?? [], ...(state.older && { nextCursor: 'older' }) }
      },
      async searchConversations(q, options) {
        assert.equal(q, 'artifact:unlinked')
        assert.deepEqual(options, { conversationId: 2, limit: 3 })
        return { hits: [
          { conversationId: 5, entryId: 50, snippet: q }, { conversationId: 2, entryId: 20, snippet: `${q}-other` },
          { conversationId: 2, entryId: 12, snippet: `[file](${q})` },
        ], hasMore: true }
      },
    },
    plugins: [
      { id: COLLABORATION_PLUGIN_ID, definePlugin: registerConversationQueries },
      { id: pluginId, definePlugin(ctx) {
        registerProjectArtifacts(ctx, { members: () => members, membership: () => ({ projectId: project.id, joinedAt: 1, generation: 1 }), require(id) {
          if (id !== project.id) throw new HelmxError('project_not_found', 'not found', 404)
          return project
        } })
      } },
    ],
  })
  const query = (input = {}) => h.host.invokeAction(pluginId, 'artifacts', { projectId: project.id, ...input }) as Promise<ProjectArtifactPage>
  const explicit = (conversationIds: number[], input = {}) => h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'artifacts', { conversationIds, ...input }) as Promise<ConversationArtifactPage>
  return { ...h, query, explicit, state, files, entries, listCalls, detailCalls, members }
}

test('project artifacts scope, redact and page metadata before locating real entries', async t => {
  const f = await fixture(t)
  const action = f.host.listActions().find(a => a.pluginId === pluginId && a.id === 'artifacts')!
  assert.equal(action.visibility, 'public')
  assert.ok(action.readOnly && action.idempotent && action.exposeToPrompt === false)
  const first = await f.query({ limit: 2 })
  assert.equal(first.total, 4)
  assert.deepEqual(f.listCalls.sort(), [1, 2, 3, 4])
  assert.deepEqual(f.detailCalls, [4])
  assert.deepEqual(first.items.map(i => [i.artifact.id, i.source, i.entryId]), [['appendix', 'registered', 41], ['report', 'generated', 40]])
  assert.equal(first.items[0]?.conversationTitle, 'Session 4 ***')
  assert.doesNotMatch(JSON.stringify(first), /SECRET|private|"path"/)
  const next = await f.query({ offset: 2 })
  assert.deepEqual(next.items.map(i => [i.artifact.id, i.source, i.entryId]), [['input', 'user', 11], ['unlinked', 'upload', undefined]])
  assert.ok(!Object.hasOwn(next.items[1]!, 'entryId'))
  assert.equal((await f.query({ q: '  SESSION 4  ' })).total, 2)
  assert.equal((await f.query({ q: 'SECRET' })).total, 0)
  assert.equal((await f.query({ q: 'MARKDOWN' })).total, 4)
  assert.deepEqual(await f.query({ offset: 4 }), { total: 4, items: [] })
  for (const input of [{ offset: -1 }, { limit: 51 }, { limit: 0 }, { q: 1 }, { q: 'x'.repeat(1001) }, { conversationId: 5 }]) {
    await assertRejectsCode(() => f.query(input), 'validation_error')
  }
  await assertRejectsCode(() => f.query({ projectId: 'gone' }), 'project_not_found')
})

test('older indexed links are scoped and exact, failed or read-only tool results cannot claim authorship', async t => {
  const f = await fixture(t)
  f.state.older = true
  f.entries.get(2)!.push({ id: 23, kind: 'pi.tool-result', model: [
    { role: 'toolResult', toolName: 'write', isError: true, details: { artifactId: 'unlinked' } },
    { role: 'toolResult', toolName: 'read_artifact', details: { artifactId: 'unlinked' } },
  ] })
  const item = (await f.query({ q: 'unlinked' })).items[0]!
  assert.equal(item.entryId, 12)
  assert.equal(item.source, 'upload')
  assert.deepEqual(f.detailCalls, [2])
})

test('creation markers take precedence over subsequent links and reused attachments', async t => {
  const f = await fixture(t)
  f.entries.set(2, [
    { kind: 'pi.tool-result', id: 17, model: [{ role: 'toolResult', toolName: 'register_artifact', content: '[Artifact] id=unlinked name=file.txt' }] },
    { kind: 'helmx.input', id: 18, data: { origin: 'human', attachments: [{ id: 'unlinked' }] } },
    { kind: 'pi.assistant', id: 19, model: [{ role: 'assistant', content: 'artifact:unlinked' }] },
  ])
  const item = (await f.query({ q: 'unlinked' })).items[0]!
  assert.equal(item.entryId, 17)
  assert.equal(item.source, 'generated')
  f.state.older = true
  f.entries.get(2)!.shift()
  const reused = (await f.query({ q: 'unlinked' })).items[0]!
  assert.equal(reused.entryId, 18)
  assert.equal(reused.source, 'upload')
})

test('membership changes invalidate even off-page counts, deletion and disable leave no cached results', async t => {
  const f = await fixture(t)
  f.state.onRead = () => { f.members.splice(1) }
  await assertRejectsCode(() => f.query({ limit: 1 }), 'project_membership_changed', 409)
  assert.equal((await f.query()).total, 3)
  f.conversations.delete(3)
  assert.equal((await f.query()).total, 1)
  f.members.length = 0
  f.listCalls.length = 0
  assert.deepEqual(await f.query(), { total: 0, items: [] })
  assert.deepEqual(f.listCalls, [])
  await f.host.disable(pluginId)
  assert.ok(!f.host.listActions().some(a => a.pluginId === pluginId))
})

test('explicit roots and projects share filtered pages and verified sources, independent of either plugin being disabled', async t => {
  const f = await fixture(t)
  const page = await f.explicit([1, 1, 2])
  assert.deepEqual(f.listCalls.sort(), [1, 2, 3, 4])
  assert.deepEqual(page, await f.query())
  const options = { q: '  SESSION 4 ', offset: 1, limit: 1 }
  const filtered = await f.query(options)
  await f.host.disable(pluginId)
  assert.deepEqual(await f.explicit([1], options), filtered)
  assert.deepEqual(filtered.items.map(i => [i.source, i.entryId]), [['generated', 40]])
  assert.deepEqual((await f.explicit([5])).items.map(i => i.artifact.id), ['fork'])
  assert.equal((await f.explicit([1], { q: 'fork' })).total, 0)
  await f.host.enable(pluginId)
  await f.host.disable(COLLABORATION_PLUGIN_ID)
  assert.deepEqual(await f.query(), page)
})

test('explicit artifacts reject a changed execution tree even if only an off-page source moved', async t => {
  const f = await fixture(t)
  f.state.onRead = () => { f.conversations.get(3)!.parentConversationId = 5 }
  await assertRejectsCode(() => f.explicit([1], { offset: 2 }), 'conversation_scope_changed', 409)
  assert.deepEqual(f.detailCalls, [1])
  assert.deepEqual((await f.explicit([1])).items.map(i => i.artifact.id), ['input'])
})
