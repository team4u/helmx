import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { ARCHIVED_TAG, type ContextReference } from '@helmx/protocol'
import { COLLABORATION_PLUGIN_ID as work, createCollaborationPlugin, type CollaborationRevision } from '../src/collaboration.js'
import type { DiscussionDestination } from '../src/collaboration/discussion.js'
import type { DiscussionTopic, TopicList } from '../src/collaboration/topics.js'
import { createMemoryPlugin } from '../src/memory.js'
import { PROJECTS_PLUGIN_ID as projects, createProjectsPlugin } from '../src/projects.js'
import { assertRejectsCode, deferred, openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'

const suggestions = [{ title: 'Release', draft: 'Which platforms?' }]
async function fixture(t: TestContext, withProject = false) {
  const runtime = await openMinimalRuntime([createCollaborationPlugin(), ...(withProject ? [createProjectsPlugin(), createMemoryPlugin()] : [])], { t })
  const { kernel: { plugins, conversations }, faux } = runtime
  const { id: source } = await conversations.createConversation({ title: 'Source', ownedBy: 'helmx' })
  const { id: target } = await conversations.createConversation({ title: 'Discussion' })
  const project = (action: string, args: object) => plugins.invokeAction(projects, action, args) as Promise<{ id: string }>
  const projectId = withProject ? (await project('create', { name: 'Release' })).id : undefined
  if (projectId) {
    await project('attach', { projectId, conversationId: source })
    await project('set_main', { projectId, conversationId: source })
  }
  const scope = projectId ? { pluginId: projects, id: projectId } : null
  const memory = (action: string, args: object = {}) => plugins.invokeAction('builtin:memory', action, { projectId, ...args }) as Promise<{ content: string }>
  const offer = (anchor = {}) => plugins.invokeAction(work, 'suggest_discussion', { conversationId: source, suggestions, ...anchor }) as Promise<DiscussionDestination>
  const topics = async (conversationId = source) => (await plugins.invokeAction(work, 'topics', { conversationId }) as TopicList).topics
  const input = { conversationId: target, sourceConversationId: source, text: 'Only ship Linux builds.', scope, expectedCreatedAt: null, requestId: 'edit' }
  const bring = (patch = {}, conversationId = target) => plugins.invokeAction(work, 'bring_back', { ...input, ...patch }, { conversationId }) as Promise<DiscussionTopic>
  const send = async (reference: ContextReference) => {
    faux.setResponses([fauxAssistantMessage('Initial discussion, not the final wording.')])
    await conversations.submitInput(target, 'Discuss.', { references: [reference], ...(projectId && { meta: { [projects]: { scopeId: projectId } } }) })
    await conversations.waitForIdle(target)
    return (await conversations.getConversationDetail(target)).entries.find(e => e.kind === 'pi.assistant')!.id
  }
  const revision = () => (plugins.getPublicDoc(work, 'revision').value as CollaborationRevision).revision
  return { ...runtime, plugins, conversations, source, target, project, projectId, scope, memory, offer, topics, input, bring, send, revision }
}

test('only placed references link peers, preserve verified call anchors, and expose edited conclusions on demand', async t => {
  const { kernel, plugins, conversations, faux, source, target, offer, send, topics, bring, input, revision } = await fixture(t)
  const sourceCallId = 'offer-release'
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('collaboration_suggest_discussion', { conversationId: source, suggestions }, { id: sourceCallId })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('Choose a topic.'),
  ])
  await conversations.submitInput(source, 'Which discussions?')
  await conversations.waitForIdle(source)
  const sourceEntryId = (await conversations.getConversationDetail(source)).entries.find(e => e.kind === 'pi.assistant')!.id
  const anchor = { sourceEntryId, sourceCallId }
  const { reference } = await offer(anchor)
  assert.equal(reference.target, `conversation:${source}?entry=${anchor.sourceEntryId}`)
  assert.deepEqual((await offer({ sourceCallId })).reference, reference)
  await assertRejectsCode(() => offer({ sourceEntryId: 999999 }), 'not_found')
  await assertRejectsCode(() => offer({ ...anchor, sourceCallId: 'wrong' }), 'discussion_anchor_invalid')
  await assertRejectsCode(() => offer({ sourceCallId: ' ' }), 'validation_error')
  await assert.rejects(conversations.submitInput(target, 'Forged', { references: [{ ...reference, id: reference.id.replace(sourceCallId, 'wrong') }] }))
  assert.deepEqual(await topics(), [])
  await assertRejectsCode(() => bring(), 'discussion_not_found')
  const before = revision()
  const entryId = await send(reference)
  assert.ok(revision() > before)
  const [topic] = await topics()
  assert.ok(topic)
  assert.deepEqual(topic, { ...anchor, targetConversationId: target, sourceConversationId: source, createdAt: topic.createdAt, canRemember: false, scope: null })
  await send((await offer()).reference)
  assert.deepEqual(await topics(target), [topic])
  assert.deepEqual(await plugins.invokeAction(work, 'dispatches', {}), { total: 0, dispatches: [] })
  await assertRejectsCode(() => bring({}, source), 'validation_error')
  await assertRejectsCode(() => bring({ conversationId: source, sourceConversationId: target }, source), 'discussion_not_found')
  await assertRejectsCode(() => bring({ conversationId: source }, source), 'discussion_not_found')
  const fork = await conversations.forkConversation(target)
  assert.deepEqual(await topics(fork.id), [])
  await assertRejectsCode(() => bring({ conversationId: fork.id }, fork.id), 'discussion_not_found')
  await assertRejectsCode(() => bring({ entryId: 999999 }), 'not_found')
  await assertRejectsCode(() => bring({ text: ' ' }), 'validation_error')
  await assertRejectsCode(() => bring({ remember: true }), 'project_memory_unavailable')
  const old = conversations.getConversation(source)
  const saved = await bring({ entryId })
  assert.deepEqual(saved.conclusion, { text: input.text, entryId, remembered: false, createdAt: saved.conclusion!.createdAt })
  assert.deepEqual(await topics(), [saved])
  assert.deepEqual(conversations.getConversation(source), old)
  assert.ok(kernel.sessionDocStore.get(work, 'topics', target))
  let prompt = ''
  faux.setResponses([ctx => { prompt = JSON.stringify(ctx); return fauxAssistantMessage('Noted.') }])
  await conversations.submitInput(source, 'Review the decisions.')
  await conversations.waitForIdle(source)
  assert.ok(prompt.includes(`${work}.topics`))
  assert.ok(!prompt.includes(input.text))
})

test('concurrent requests use CAS, identical retries survive reload and restart, and deletion prunes both directions', async t => {
  const { kernel, source, target, offer, send, bring, dataDir, close, input } = await fixture(t)
  await send((await offer()).reference)
  const [one, same] = await Promise.all([bring(), bring()])
  assert.deepEqual(one, same)
  await assertRejectsCode(() => bring({ text: 'Changed' }), 'request_id_conflict')
  const expectedCreatedAt = one.conclusion!.createdAt
  const results = await Promise.allSettled(['A', 'B'].map(text => bring({ text, requestId: text, expectedCreatedAt })))
  const winner = results.find(r => r.status === 'fulfilled')!.value
  assert.ok(winner.conclusion!.createdAt > expectedCreatedAt)
  assert.equal(results.find(r => r.status === 'rejected')?.reason.code, 'discussion_conflict')
  await kernel.plugins.disable(work)
  await kernel.plugins.enable(work)
  assert.deepEqual(await bring(), one)
  await close()
  const { kernel: next } = await openMinimalRuntime([createCollaborationPlugin()], { t, dataDir })
  assert.deepEqual(await next.plugins.invokeAction(work, 'topics', { conversationId: target }), { topics: [winner] })
  assert.deepEqual(await next.plugins.invokeAction(work, 'bring_back', input), one)
  await next.plugins.disable(work)
  await next.conversations.deleteConversation(source)
  await next.plugins.enable(work)
  assert.deepEqual(await next.plugins.invokeAction(work, 'topics', { conversationId: target }), { topics: [] })
  assert.equal(next.sessionDocStore.get(work, 'topics', target), undefined)
})

test('a project main can receive a convention, with no fallback, clobber or duplicate on retries and concurrent edits', async t => {
  const { plugins, project, projectId, offer, send, input, topics, memory, bring, source, target } = await fixture(t, true)
  await send((await offer()).reference)
  await memory('set', { text: 'Keep this.' })
  assert.equal((await topics())[0]?.canRemember, true)
  const saved = await bring()
  assert.equal((await memory('get')).content, 'Keep this.')
  const edit = { remember: true, requestId: 'remember', expectedCreatedAt: saved.conclusion!.createdAt }
  await plugins.disable('builtin:memory')
  assert.equal((await topics())[0]?.canRemember, false)
  await assertRejectsCode(() => bring(edit), 'project_memory_unavailable')
  await plugins.enable('builtin:memory')
  await memory('configure', { enabled: false })
  assert.equal((await topics())[0]?.canRemember, false)
  await assertRejectsCode(() => bring(edit), 'memory_disabled_for_project')
  await memory('configure', { enabled: true })
  await assertRejectsCode(() => bring({ ...edit, text: 'x'.repeat(4000) }), 'memory_limit_exceeded')
  assert.deepEqual(await topics(), [saved])
  const [a, b] = await Promise.all([bring(edit), bring(edit), memory('set', { text: 'Other rule.', mode: 'append' })])
  assert.deepEqual(a, b)
  assert.ok(a.conclusion?.remembered)
  await bring({ ...edit, requestId: 'again', expectedCreatedAt: a.conclusion.createdAt })
  assert.deepEqual((await memory('get')).content.split('\n').sort(), ['Keep this.', 'Other rule.', input.text].sort())
  await project('set_main', { projectId, conversationId: target })
  assert.equal((await topics())[0]?.sourceConversationId, source)
  await plugins.disable(projects)
  await assertRejectsCode(() => offer(), 'discussion_scope_unavailable')
  assert.deepEqual(await topics(), [])
  await assertRejectsCode(() => bring(edit), 'discussion_scope_changed')
  await plugins.enable(projects)
  assert.equal((await topics()).length, 1)
})

test('moving either endpoint or archiving a project or conversation hides the link and rejects writes', async t => {
  const { kernel, conversations, plugins, source, target, project, projectId, offer, send, topics, bring } = await fixture(t, true)
  await send((await offer()).reference)
  await assertRejectsCode(() => bring({ scope: null }), 'discussion_scope_changed')
  await project('archive', { projectId })
  assert.deepEqual(await topics(), [])
  await assertRejectsCode(() => bring(), 'discussion_scope_changed')
  await project('restore', { projectId })
  for (const conversationId of [source, target]) {
    await conversations.updateConversation(conversationId, { tags: [ARCHIVED_TAG] })
    assert.deepEqual(await topics(target), [])
    await assertRejectsCode(() => bring(), 'discussion_scope_changed')
    await conversations.updateConversation(conversationId, { tags: [] })
    await project('detach', { projectId, conversationId })
    assert.deepEqual(await topics(), [])
    await assertRejectsCode(() => bring(), 'discussion_scope_changed')
    await project('attach', { projectId, conversationId })
  }
  assert.equal((await topics()).length, 1)
  await plugins.disable(work)
  await project('detach', { projectId, conversationId: source })
  await plugins.enable(work)
  assert.deepEqual(await topics(), [])
  await assertRejectsCode(() => bring(), 'discussion_scope_changed')
  await conversations.deleteConversation(target)
  assert.equal(kernel.sessionDocStore.get(work, 'topics', target), undefined)
  assert.deepEqual(await topics(), [])
})

test.for([true, false])('reconcile only placed references after downtime (withdrawn=%s)', async (withdrawn, t) => {
  const { plugins, conversations, faux, target, offer, topics } = await fixture(t)
  const started = deferred(), release = deferred()
  faux.setResponses([async () => { started.resolve(); await release.promise; return fauxAssistantMessage('Done') }, fauxAssistantMessage('Received')])
  const { reference } = await offer()
  await conversations.submitInput(target, 'Hold')
  try {
    await started.promise
    const admission = await conversations.submitInput(target, 'Later', { references: [reference], whenBusy: 'followUp' })
    assert.ok(admission.status === 'accepted')
    assert.deepEqual(await topics(), [])
    await plugins.disable(work)
    if (withdrawn) await conversations.withdrawQueuedInput(target, { submissionId: admission.submissionId })
  } finally { release.resolve() }
  await conversations.waitForIdle(target)
  await plugins.enable(work)
  assert.equal((await topics()).length, withdrawn ? 0 : 1)
})

test('deleting a source removes only its own links and an independent pair never gains project privileges', async t => {
  const { plugins, conversations, kernel, target, source, send, offer, topics, bring } = await fixture(t)
  await send((await offer()).reference)
  const { id: other } = await conversations.createConversation({})
  const second = await plugins.invokeAction(work, 'suggest_discussion', { conversationId: other, suggestions }) as DiscussionDestination
  await send(second.reference)
  const saved = await bring()
  await assertRejectsCode(() => bring({ sourceConversationId: other }), 'request_id_conflict')
  await conversations.deleteConversation(other)
  assert.deepEqual(await topics(target), [saved])
  await plugins.register(createProjectsPlugin())
  const { id: projectId } = await plugins.invokeAction(projects, 'create', { name: 'Moved' }) as { id: string }
  for (const conversationId of [target, source]) await plugins.invokeAction(projects, 'attach', { projectId, conversationId })
  assert.deepEqual(await topics(), [])
  await plugins.disable(projects)
  assert.deepEqual(await topics(), [])
  await assertRejectsCode(() => bring(), 'discussion_scope_changed')
  await conversations.deleteConversation(source)
  await waitFor(() => kernel.sessionDocStore.get(work, 'topics', target) === undefined)
})
