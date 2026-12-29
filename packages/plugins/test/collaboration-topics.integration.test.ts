import assert from 'node:assert/strict'
import { test, vi, type TestContext } from 'vitest'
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
  if (projectId) await project('attach', { projectId, conversationId: source })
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

for (const withProject of [false, true]) test(`an existing discussion pins the receiver and keeps the source link and return path (project=${withProject})`, async t => {
  const { plugins, source, target, scope, conversations, send, topics, bring, project, projectId } = await fixture(t, withProject)
  const other = await conversations.createConversation({ title: 'Other' })
  if (projectId) {
    await project('attach', { projectId, conversationId: target })
    await project('attach', { projectId, conversationId: other.id })
  }
  const { reference } = await plugins.invokeAction(work, 'discussion_source', {
    conversationId: source, expectedScope: scope, targetConversationId: target,
  }) as DiscussionDestination
  await assert.rejects(conversations.submitInput(other.id, 'Wrong recipient', { references: [reference] }))
  assert.deepEqual(await topics(), [])
  const entryId = await send(reference)
  const [link] = await topics()
  assert.equal(link?.targetConversationId, target)
  assert.deepEqual(link?.scope, scope)
  assert.equal((await bring({ entryId })).conclusion?.entryId, entryId)
})

test('long conclusions round-trip in full while previews stay bounded and project memory remains opt-in', async t => {
  const { plugins, target, source, offer, send, topics, bring, memory } = await fixture(t, true)
  const entryId = await send((await offer()).reference)
  const text = '第一段\n' + '这是长篇结论。'.repeat(8000) + '\n最后一句。'
  const saved = await bring({ entryId, text })
  assert.equal(saved.conclusion?.text, text)
  const list = async (conversationId: number, options: object) =>
    (await plugins.invokeAction(work, 'topics', { conversationId, ...options }) as TopicList).topics
  const preview = (await list(source, { preview: true }))[0]!.conclusion!
  assert.ok(preview.text.startsWith('第一段') && preview.text.length < 500)
  assert.equal(preview.truncated, true)
  assert.equal(preview.entryId, entryId)
  assert.deepEqual(await list(source, { peerConversationId: target }), [saved])
  assert.deepEqual(await list(target, { peerConversationId: source }), [saved])
  assert.deepEqual(await list(target, { peerConversationId: target }), [])
  const edit = { requestId: 'long-edit', text: text + '修订', expectedCreatedAt: saved.conclusion!.createdAt }
  await assertRejectsCode(() => bring({ ...edit, remember: true }, source), 'memory_limit_exceeded')
  assert.deepEqual(await topics(), [saved])
  const revised = await bring(edit, source)
  assert.equal(revised.conclusion?.text, edit.text)
  await plugins.disable(work)
  await plugins.enable(work)
  assert.deepEqual(await topics(), [revised])
  assert.ok(!(await memory('get')).content.includes('第一段'))
})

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
  const resolve = (extra = {}) => plugins.invokeAction(work, 'discussion_source', { conversationId: source, sourceEntryId, expectedScope: null, ...extra })
  const { suggestions: _suggestions, ...expected } = await offer({ sourceEntryId })
  assert.deepEqual(await resolve(), expected)
  await assertRejectsCode(() => resolve({ sourceEntryId: 999999 }), 'not_found')
  await assertRejectsCode(() => resolve({ expectedScope: { pluginId: projects, id: 'other' } }), 'discussion_source_changed')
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
  assert.deepEqual(await plugins.invokeAction(work, 'work', { range: 'global', includeClosed: true }), { total: 0, items: [], unavailable: [] })
  assert.deepEqual(await plugins.invokeAction(work, 'topics', { conversationId: target }, { conversationId: source }), { topics: [topic] })
  await assertRejectsCode(() => bring({ conversationId: source, sourceConversationId: target }, source), 'discussion_not_found')
  await assertRejectsCode(() => bring({ conversationId: source }, source), 'discussion_not_found')
  const fork = await conversations.forkConversation(target)
  assert.deepEqual(await topics(fork.id), [])
  await assertRejectsCode(() => bring({ conversationId: fork.id }, fork.id), 'discussion_not_found')
  await assertRejectsCode(() => bring({ entryId: 999999 }), 'not_found')
  await assertRejectsCode(() => bring({ text: ' ' }), 'validation_error')
  await assertRejectsCode(() => bring({ remember: true }), 'project_memory_unavailable')
  const old = conversations.getConversation(source)
  const saved = await bring({ entryId }, source)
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

test('explicit discussion endpoints support remote edits while preserving scoped callers and answer ownership', async t => {
  const { plugins, conversations, faux, source, target, offer, send, input, bring, topics } = await fixture(t)
  const entryId = await send((await offer()).reference)
  const { id: outsider } = await conversations.createConversation({})
  faux.setResponses([fauxAssistantMessage('Answer in source')])
  await conversations.submitInput(source, 'Question')
  await conversations.waitForIdle(source)
  const sourceAnswer = (await conversations.getConversationDetail(source)).entries.find(e => e.kind === 'pi.assistant')!
  const question = (await conversations.getConversationDetail(target)).entries.find(e => e.kind === 'helmx.input')!
  const scoped = (conversationId: number, patch = {}) => plugins.invokeAction(work, 'bring_back', { ...input, ...patch }, { conversationId },
    { surface: 'http', authKind: 'process', callerPrincipal: 'acp' })
  await assertRejectsCode(() => scoped(source), 'validation_error')
  const first = await bring({ entryId }, outsider)
  const edit = { text: 'Add Windows builds.', entryId, expectedCreatedAt: first.conclusion!.createdAt, requestId: 'source-edit' }
  await assertRejectsCode(() => scoped(outsider, edit), 'validation_error')
  await assertRejectsCode(() => bring({ ...edit, entryId: sourceAnswer.id }, source), 'not_found')
  await assertRejectsCode(() => bring({ ...edit, entryId: question.id }, source), 'discussion_anchor_invalid')
  await assertRejectsCode(() => bring({ ...edit, scope: { pluginId: projects, id: 'other' } }, source), 'discussion_scope_changed')
  const revised = await bring(edit, outsider)
  assert.deepEqual(await plugins.invokeAction(work, 'bring_back', { ...input, ...edit }), revised)
  assert.deepEqual([revised.targetConversationId, revised.sourceConversationId, revised.conclusion?.entryId], [target, source, entryId])
  assert.equal(revised.conclusion?.text, edit.text)
  assert.deepEqual(await bring(edit, source), revised)
  assert.deepEqual(await bring(edit, target), revised)
  await assertRejectsCode(() => bring({ ...edit, text: 'Another edit' }, source), 'request_id_conflict')
  await assertRejectsCode(() => bring({ ...edit, requestId: 'late' }, source), 'discussion_conflict')
  assert.deepEqual(await topics(target), [revised])
  assert.deepEqual(await topics(source), [revised])
})

test('bring_back verifies artifact ownership within the target execution tree and replays the saved choice', async t => {
  const { kernel, conversations, plugins, source, target, offer, send, topics, bring } = await fixture(t)
  await send((await offer()).reference)
  const child = await conversations.createConversation({ parentConversationId: target })
  const fork = await conversations.forkConversation(target)
  const upload = async (conversationId: number) => {
    const { id } = await kernel.artifacts.writeUploaded(conversationId, { name: 'release.txt', bytes: Buffer.from('Linux') })
    return { id, conversationId }
  }
  const local = await upload(target), artifact = await upload(child.id)
  const spill = await kernel.artifacts.writeSpillArtifact(target, 'diagnostics', 'internal')
  for (const invalid of [await upload(source), await upload(fork.id), { ...artifact, conversationId: target },
    { id: 'missing', conversationId: target }, { id: spill.id, conversationId: target }]) {
    await assertRejectsCode(() => bring({ artifact: invalid }), 'discussion_artifact_unavailable')
  }
  const saved = await bring({ artifact })
  assert.deepEqual(saved.conclusion?.artifact, { ...artifact, name: 'release.txt' })
  await assertRejectsCode(() => bring({ artifact: local }), 'request_id_conflict')
  const revised = await bring({ artifact: local, expectedCreatedAt: saved.conclusion!.createdAt, requestId: 'local' }, source)
  assert.deepEqual(revised.conclusion?.artifact, { ...local, name: 'release.txt' })
  await plugins.disable(work)
  await conversations.deleteConversation(child.id)
  await plugins.enable(work)
  assert.deepEqual(await bring({ artifact }), saved)
  assert.deepEqual(await topics(), [revised])
})

test('a failed flush publishes neither a conclusion nor a receipt and a retry preserves other links', async t => {
  const { kernel, plugins, conversations, faux, source, target, offer, send, topics, bring, revision } = await fixture(t)
  await send((await offer()).reference)
  const other = await conversations.createConversation({})
  const second = await plugins.invokeAction(work, 'suggest_discussion', { conversationId: other.id, suggestions }) as DiscussionDestination
  await send(second.reference)
  const peer = await bring({ sourceConversationId: other.id, requestId: 'peer' })
  const third = await conversations.createConversation({})
  const { reference } = await plugins.invokeAction(work, 'suggest_discussion', { conversationId: third.id, suggestions }) as DiscussionDestination
  const started = deferred(), resume = deferred()
  faux.setResponses([async () => { started.resolve(); await resume.promise; return fauxAssistantMessage('Done') }, fauxAssistantMessage('Received')])
  await conversations.submitInput(target, 'Hold')
  await started.promise
  await conversations.submitInput(target, 'Later', { requestId: 'late-link', references: [reference], whenBusy: 'followUp' })
  const before = await topics(), version = revision()
  const entered = deferred(), release = deferred()
  const flush = vi.spyOn(kernel.sessionDocStore, 'flush').mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    throw new Error('test flush failure')
  })
  const failure = assert.rejects(bring(), /test flush failure/)
  try {
    await entered.promise
    assert.deepEqual(await topics(), before)
    assert.equal(revision(), version)
    resume.resolve()
    await waitFor(async () => (await conversations.getConversationSubmission(target, 'late-link'))?.status === 'done')
  } finally {
    resume.resolve()
    release.resolve()
    await failure
    flush.mockRestore()
  }
  await conversations.waitForIdle(target)
  await waitFor(async () => (await topics(third.id)).length === 1)
  assert.deepEqual(await topics(), before)
  assert.equal(revision(), version + 1)
  await plugins.disable(work)
  await plugins.enable(work)
  assert.deepEqual(await topics(source), before)
  const retry = vi.spyOn(kernel.sessionDocStore, 'flush').mockRejectedValueOnce(new Error('real retry'))
  try { await assert.rejects(bring(), /real retry/) } finally { retry.mockRestore() }
  const saved = await bring()
  assert.deepEqual(await bring(), saved)
  assert.deepEqual(await topics(source), [saved])
  assert.deepEqual(await topics(other.id), [peer])
  assert.equal((await topics(third.id))[0]?.targetConversationId, target)
  assert.equal((await topics(target)).length, 3)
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
  assert.deepEqual(await next.plugins.invokeAction(work, 'bring_back', input, { conversationId: target }), one)
  await next.plugins.disable(work)
  await next.conversations.deleteConversation(source)
  await next.plugins.enable(work)
  assert.deepEqual(await next.plugins.invokeAction(work, 'topics', { conversationId: target }), { topics: [] })
  assert.equal(next.sessionDocStore.get(work, 'topics', target), undefined)
})

test('a project discussion can record a convention, with no fallback, clobber or duplicate on retries and concurrent edits', async t => {
  const { kernel, plugins, offer, send, input, topics, memory, bring, source } = await fixture(t, true)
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
  const failed = vi.spyOn(kernel.sessionDocStore, 'flush').mockRejectedValueOnce(new Error('test flush failure'))
  try { await assertRejectsCode(() => bring(edit, source), 'discussion_save_failed') } finally { failed.mockRestore() }
  assert.deepEqual(await topics(), [saved])
  assert.ok((await memory('get')).content.includes(input.text))
  const [a, b] = await Promise.all([bring(edit, source), bring(edit), memory('set', { text: 'Other rule.', mode: 'append' })])
  assert.deepEqual(a, b)
  assert.ok(a.conclusion?.remembered)
  await bring({ ...edit, requestId: 'again', expectedCreatedAt: a.conclusion.createdAt })
  assert.deepEqual((await memory('get')).content.split('\n').sort(), ['Keep this.', 'Other rule.', input.text].sort())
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

test.for(['steer', 'followUp'] as const)('restart checks the references actually placed during downtime (%s)', async (whenBusy, t) => {
  const { plugins, kernel, conversations, faux, target, source, offer, project, projectId, scope, close, dataDir } = await fixture(t, true)
  const other = await conversations.createConversation({})
  for (const conversationId of [target, other.id]) await project('attach', { projectId, conversationId })
  const { reference } = await offer()
  const second = await plugins.invokeAction(work, 'suggest_discussion', { conversationId: other.id, suggestions }) as DiscussionDestination
  await plugins.register({ id: 'test:strip-reference', definePlugin(ctx) {
    ctx.hook.onInput(({ conversationId, input }) => {
      if (input.references) return { action: 'transform', value: { conversationId, input: { ...input, references: [second.reference] } } }
    }, { priority: -200 })
  } })
  const started = deferred(), release = deferred()
  faux.setResponses([async () => { started.resolve(); await release.promise; return fauxAssistantMessage('Done') }, fauxAssistantMessage('Received')])
  await conversations.submitInput(target, 'Hold')
  try {
    await started.promise
    await conversations.submitInput(target, 'Later', {
      references: [reference, second.reference], whenBusy,
      // Force the compact input preview to drop the request id.
      ...(whenBusy === 'steer' && { requestId: 's'.repeat(150), meta: { note: 'n'.repeat(70_000) } }),
    })
    assert.ok(kernel.sessionDocStore.get(work, 'topic-inputs', target))
    await plugins.disable(work)
  } finally { release.resolve() }
  await conversations.waitForIdle(target)
  await project('detach', { projectId, conversationId: other.id })
  await close()
  const { kernel: next } = await openMinimalRuntime([createCollaborationPlugin(), createProjectsPlugin()], { t, dataDir })
  const detail = next.conversations.getConversationDetail.bind(next.conversations)
  const pages = vi.spyOn(next.conversations, 'getConversationDetail').mockImplementation((id, opts) => detail(id, { ...opts, limit: 1 }))
  try {
    await next.plugins.enable(work)
    assert.ok(pages.mock.calls.some(([id, opts]) => id === target && opts?.cursor))
  } finally { pages.mockRestore() }
  const topics = async (conversationId: number) => (await next.plugins.invokeAction(work, 'topics', { conversationId }) as TopicList).topics
  assert.deepEqual(await topics(source), [])
  assert.deepEqual(await topics(target), [])
  await next.plugins.invokeAction(projects, 'attach', { projectId, conversationId: other.id })
  const recovered = await topics(target)
  assert.deepEqual(recovered.map(row => [row.sourceConversationId, row.scope]), [[other.id, scope]])
  assert.equal(next.sessionDocStore.get(work, 'topic-inputs', target), undefined)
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

test('cross-project topics expose only the chosen background, allow explicit returns and isolate both project memories', async t => {
  const { project, projectId, scope, memory, source, target, offer, topics, bring, conversations, faux, plugins } = await fixture(t, true)
  const { id } = await project('create', { name: 'Destination' })
  const targetScope = { pluginId: projects, id }
  await memory('set', { text: 'Private source convention' })
  await memory('set', { projectId: id, text: 'Target convention' })
  faux.setResponses([fauxAssistantMessage('Private source reply')])
  await conversations.submitInput(source, 'Private source question')
  await conversations.waitForIdle(source)
  const sourceEntryId = (await conversations.getConversationDetail(source)).entries.find(e => e.kind === 'pi.assistant')!.id
  const { reference } = await offer({ expectedScope: scope, sourceEntryId, suggestions: [{ ...suggestions[0], targetScope }] })
  assert.deepEqual(await topics(), [])
  let prompt = ''
  faux.setResponses([ctx => { prompt = JSON.stringify(ctx); return fauxAssistantMessage('Review this.') }])
  await conversations.submitInput(target, 'Edited background', { references: [reference], meta: { [projects]: { scopeId: id } } })
  await conversations.waitForIdle(target)
  assert.match(prompt, /Edited background/)
  assert.doesNotMatch(prompt, /Private source|Discussion source: conversation/)
  const [link] = await topics()
  assert.deepEqual(link, { sourceConversationId: source, targetConversationId: target, scope, targetScope, sourceEntryId, createdAt: link?.createdAt, canRemember: false })
  assert.deepEqual(await topics(target), [link])
  await assertRejectsCode(() => bring(), 'discussion_scope_changed')
  await assertRejectsCode(() => bring({ targetScope: scope }), 'discussion_scope_changed')
  await assertRejectsCode(() => bring({ targetScope, remember: true }), 'project_memory_unavailable')
  const before = conversations.getConversation(source)
  const saved = await bring({ targetScope })
  assert.deepEqual(conversations.getConversation(source), before)
  assert.equal(saved.conclusion?.remembered, false)
  assert.equal((await memory('get')).content, 'Private source convention')
  assert.equal((await memory('get', { projectId: id })).content, 'Target convention')
  await plugins.disable(work)
  await plugins.enable(work)
  assert.deepEqual(await topics(), [saved])
  await project('archive', { projectId: id })
  assert.deepEqual(await topics(), [])
  await assertRejectsCode(() => bring({ targetScope }), 'discussion_scope_changed')
  await project('restore', { projectId: id })
  await plugins.disable(projects)
  assert.deepEqual(await topics(target), [])
  await plugins.enable(projects)
  assert.deepEqual(await topics(target), [saved])
  for (const [conversationId, group] of [[source, projectId], [target, id]] as const) {
    await project('detach', { projectId: group, conversationId })
    assert.deepEqual(await topics(), [])
    await assertRejectsCode(() => bring({ targetScope }), 'discussion_scope_changed')
    await project('attach', { projectId: group, conversationId })
  }
  const next = await project('create', { name: 'Next' })
  const moved = { pluginId: projects, id: next.id }
  await project('attach', { projectId: next.id, fromProjectId: id, conversationId: target })
  const proposal = await offer({ expectedScope: scope, suggestions: [{ ...suggestions[0], targetScope: moved, targetConversationId: target }] })
  faux.setResponses([fauxAssistantMessage('Reviewed again')])
  await conversations.submitInput(target, 'New context', { references: [proposal.reference] })
  await conversations.waitForIdle(target)
  assert.deepEqual((await topics()).map(t => t.targetScope), [moved])
  const replacement = await bring({ targetScope: moved, requestId: 'moved', text: 'New conclusion' })
  assert.equal(replacement.conclusion?.text, 'New conclusion')
  await project('attach', { projectId: id, fromProjectId: next.id, conversationId: target })
  assert.deepEqual(await topics(), [saved])
})
