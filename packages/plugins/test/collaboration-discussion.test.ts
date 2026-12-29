import assert from 'node:assert/strict'
import { test } from 'vitest'
import { HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, type ContextReference, type PluginContextResolver, type PluginDefinition } from '@helmx/protocol'
import { COLLABORATION_PLUGIN_ID as pluginId, COLLABORATION_SCOPE_CAPABILITY_ID, type CollaborationScope, type ScopeProvider } from '../src/collaboration/contracts.js'
import { DISCUSSION_ACTION, DISCUSSION_TOOL, registerDiscussion, type DiscussionDestination } from '../src/collaboration/discussion.js'
import { assertRejectsCode, makeConversationSummary, openPluginHostHarness } from './helpers/plugin-test-env.js'

const topic = { title: 'Release', draft: 'Which platforms?' }
const suggestion = { conversationId: 1, suggestions: [topic] }
const peer = { ...topic, targetConversationId: 2 }
const providerId = 'builtin:groups'
const scope = { pluginId: providerId, id: 'alpha' }
const directory = { pluginId: providerId, doc: 'groups' }

async function setup(t: Parameters<typeof openPluginHostHarness>[0], withProvider = false) {
  const group: CollaborationScope = { id: 'alpha', defaultProfileId: 'design', defaultWorkspaceId: 'web', workspaces: [{ id: 'web', nodeId: 'local', cwd: '/web' }] }
  const other: CollaborationScope = { id: 'beta', workspaces: [] }
  const members = new Map([[1, group], [2, group], [3, other]])
  const joins: number[] = []
  const provider: PluginDefinition = {
    id: providerId,
    definePlugin(ctx) {
      ctx.provide<ScopeProvider>(COLLABORATION_SCOPE_CAPABILITY_ID, {
        directoryDoc: directory.doc, rootScopeId: id => members.get(id)?.id, resolve: id => members.get(id), get: id => [group, other].find(g => g.id === id),
        exclusive: fn => fn(), async attach() { assert.fail('suggestions must not attach a conversation') },
      })
      // Register the joining hook first to prove validation runs before any membership write.
      ctx.hook.onInput(({ input, conversationId }) => {
        const meta = input.meta?.[providerId] as { scopeId: string } | undefined
        if (meta?.scopeId && !members.has(conversationId)) {
          joins.push(conversationId)
          members.set(conversationId, meta.scopeId === group.id ? group : other)
        }
      })
    },
  }
  const h = await openPluginHostHarness(t, {
    plugins: [...(withProvider ? [provider] : []), { id: pluginId, definePlugin: registerDiscussion }],
    seedConversations: [makeConversationSummary({ id: 1, title: 'Planning', profileId: 'author', cwd: '/temporary' }),
      ...[2, 3, 4].map(id => makeConversationSummary({ id })), makeConversationSummary({ id: 5, parentConversationId: 1 })],
  })
  const act = (input: unknown = suggestion) => h.host.invokeAction(pluginId, DISCUSSION_ACTION, input) as Promise<DiscussionDestination>
  const receive = (conversationId: number, reference: ContextReference, scopeId?: string | null) => h.host.runHook('input', {
    conversationId, input: { id: 'request', text: 'Discuss only', origin: 'human', createdAt: 1, references: [reference],
      ...(scopeId !== undefined && { meta: { [providerId]: { scopeId } } }) },
  })
  const resolve = (id: number, reference: ContextReference) => h.host.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID)[0]!.impl
    .resolve({ purpose: 'input', conversation: h.conversations.get(id)!, reference, maxBytes: 1024 })
  return { ...h, act, group, other, members, joins, receive, resolve }
}

test('standalone native, process and run_action calls agree on the source, without creating work or copying a temporary environment', async t => {
  const h = await setup(t)
  const tool = h.host.listTools(h.conversations.get(1)).find(spec => spec.name === DISCUSSION_TOOL)!
  assert.equal(tool.sourceKind, 'action')
  assert.ok(!h.host.listTools(h.conversations.get(5)).some(spec => spec.name === DISCUSSION_TOOL))
  const input = { ...suggestion, suggestions: [peer, { title: ' Testing ', description: ' Choose browser coverage. ', draft: ' Which browsers? ' }] }
  const result = await h.host.executeTool(DISCUSSION_TOOL, input, { conversationId: 1, callId: 'offer' }) as DiscussionDestination
  const proposal = { ...suggestion, suggestions: [peer, { title: 'Testing', description: 'Choose browser coverage.', draft: 'Which browsers?' }], scope: null }
  assert.deepEqual(tool.projectPresentationMeta?.(input, result), proposal)
  assert.deepEqual(result, { ...proposal, profileId: 'author', reference: { provider: pluginId, id: '1', label: 'Planning', target: 'conversation:1', icon: 'message-square' } })
  for (const caller of [{ surface: 'run_action' }, { surface: 'http', authKind: 'process', callerPrincipal: 'acp' }] as const) {
    const invoke = (conversationId?: number) => h.host.invokeAction(pluginId, DISCUSSION_ACTION, input, { conversationId }, caller)
    assert.deepEqual(await invoke(1), result)
    if (caller.surface === 'http') {
      await assertRejectsCode(() => invoke(2), 'validation_error')
      await assertRejectsCode(() => invoke(), 'conversation_scope_violation')
    } else assert.deepEqual(await invoke(2), result)
  }
  assert.equal((await h.receive(2, result.reference)).action, 'transform')
  assert.match((await h.resolve(2, result.reference)).content, /Discussion source: conversation:1/)
  assert.deepEqual([h.createdConversations, h.sentInputs, h.updateCalls], [[], [], []])
})

test('requires a bounded array, a real top-level source and valid plain text for every item', async t => {
  const h = await setup(t)
  for (const input of [topic, { suggestions: [topic] }, { ...suggestion, scope }, { ...suggestion, suggestions: [] },
    { ...suggestion, suggestions: Array(6).fill(topic) }, ...[{ draft: ' /clear' }, { draft: ' ' }, { title: ' ' }, { title: 'a\nb' },
      { title: 'a'.repeat(121) }, { description: '' }, { description: '  ' }, { description: 'a\nb' }, { description: 1 },
      { description: 'a'.repeat(241) }, { draft: 'a'.repeat(2001) }, { extra: true }, { targetConversationId: 1 }]
      .map(patch => ({ ...suggestion, suggestions: [topic, { ...topic, ...patch }] }))]) {
    await assertRejectsCode(() => h.act(input), 'validation_error')
  }
  const max = { title: 't'.repeat(120), description: 's'.repeat(240), draft: 'd'.repeat(2000) }
  assert.deepEqual((await h.act({ ...suggestion, suggestions: Array(5).fill(max) })).suggestions[4], max)
  await assertRejectsCode(() => h.act({ ...suggestion, conversationId: 5 }), 'conversation_scope_violation')
  await assertRejectsCode(() => h.act({ ...suggestion, suggestions: [{ ...topic, targetConversationId: 5 }] }), 'conversation_scope_violation')
})

test('only same-scope peers qualify, and a disabled provider leaves standalone discussions available', async t => {
  const h = await setup(t, true)
  const input = { ...suggestion, suggestions: [peer] }
  const scoped = await h.act(input)
  assert.deepEqual([scoped.scope, h.host.getPublicDoc(pluginId, 'scope-directory').value, scoped.profileId, scoped.nodeId, scoped.cwd], [scope, directory, 'design', 'local', '/web'])
  for (const [conversationId, targetConversationId] of [[1, 3], [1, 4], [4, 1]]) {
    await assertRejectsCode(() => h.act({ conversationId, suggestions: [{ ...topic, targetConversationId }] }), 'conversation_scope_violation')
  }
  h.group.archived = true
  await assertRejectsCode(() => h.act(), 'scope_archived')
  await h.host.disable(providerId)
  const { reference } = await h.act(input)
  assert.notEqual(reference.id, scoped.reference.id)
  assert.equal((await h.receive(4, scoped.reference, 'alpha')).action, 'block')
  assert.equal((await h.receive(4, reference)).action, 'transform')
  await h.host.enable(providerId)
  h.group.archived = false
  assert.equal((await h.receive(4, reference, 'alpha')).action, 'block')
  assert.deepEqual(h.joins, [])
})

test('rejects invalid discussion references before a join and checks actual membership on resolution and retry', async t => {
  const h = await setup(t, true)
  const { reference } = await h.act()
  for (const id of [undefined, null, 'beta']) assert.equal((await h.receive(4, reference, id)).action, 'block')
  for (const patch of [{ id: `0${reference.id}` }, { id: `${reference.id}/extra` }, { target: 'conversation:3' }]) {
    assert.equal((await h.receive(4, { ...reference, ...patch }, 'alpha')).action, 'block')
  }
  assert.equal((await h.receive(3, reference, 'alpha')).action, 'block')
  assert.equal((await h.receive(5, reference, 'alpha')).action, 'block')
  await assertRejectsCode(() => h.resolve(4, reference), 'discussion_source_changed')
  h.members.set(1, h.other)
  assert.equal((await h.receive(4, reference, 'alpha')).action, 'block')
  assert.deepEqual(h.joins, [])
  h.members.set(1, h.group)
  assert.equal((await h.receive(4, reference, 'alpha')).action, 'transform')
  assert.deepEqual(h.joins, [4])
  assert.match((await h.resolve(4, reference)).content, /conversation:1/)
  assert.equal((await h.receive(4, reference)).action, 'transform')
  h.members.set(4, h.other)
  await assertRejectsCode(() => h.resolve(4, reference), 'discussion_source_changed')
  h.members.set(1, h.other)
  assert.equal((await h.receive(4, reference)).action, 'block')
  await assertRejectsCode(() => h.resolve(4, reference), 'discussion_source_changed')
})

test('project proposals offer a new topic or pin a named member, recheck both scopes and never start a conversation', async t => {
  const h = await setup(t, true)
  const item = { ...topic, targetScope: scope }
  const suggest = (patch = {}) => h.act({ conversationId: 4, expectedScope: null, suggestions: [{ ...item, ...patch }] })
  const result = await suggest()
  assert.deepEqual(result.suggestions, [item])
  assert.deepEqual([result.scope, result.targetScope, result.profileId, result.cwd], [null, scope, 'design', '/web'])
  assert.deepEqual((await suggest({ targetConversationId: 1 })).suggestions, [{ ...item, targetConversationId: 1 }])
  await assertRejectsCode(() => suggest({ targetConversationId: 3 }), 'conversation_scope_violation')
  await assertRejectsCode(() => suggest({ targetScope: { ...scope, pluginId: 'unknown' } }), 'discussion_scope_unavailable')
  await assertRejectsCode(() => suggest({ targetScope: { ...scope, id: 'unknown' } }), 'discussion_scope_unavailable')
  const input = { conversationId: 4, expectedScope: null, targetScope: scope, targetConversationId: 2 }
  const resolve = () => h.host.invokeAction(pluginId, 'discussion_source', input) as Promise<DiscussionDestination>
  const { reference } = await resolve()
  assert.equal((await h.receive(1, reference)).action, 'block')
  assert.equal((await h.receive(2, reference)).action, 'transform')
  h.members.set(2, h.other)
  assert.equal((await h.receive(2, reference)).action, 'block')
  await assertRejectsCode(resolve, 'conversation_scope_violation')
  h.members.set(2, h.group)
  Object.assign(h.conversations.get(2)!, { ownedBy: 'helmx', tags: ['consult'] })
  await assertRejectsCode(resolve, 'discussion_scope_unavailable')
  h.members.set(4, h.other)
  await assertRejectsCode(() => suggest(), 'discussion_source_changed')
  h.members.delete(4)
  h.group.archived = true
  await assertRejectsCode(() => suggest(), 'scope_archived')
  await h.host.disable(providerId)
  await assertRejectsCode(() => suggest(), 'discussion_scope_unavailable')
  assert.deepEqual([h.createdConversations, h.sentInputs, h.updateCalls, h.joins], [[], [], [], []])
})

test('only the selected project can receive a new topic, and the reference contains no source title or workspace', async t => {
  const h = await setup(t, true)
  const targetScope = { pluginId: providerId, id: 'beta' }
  const result = await h.act({ ...suggestion, expectedScope: scope, suggestions: [{ ...topic, targetScope }] })
  assert.deepEqual(result.suggestions, [{ ...topic, targetScope }])
  assert.deepEqual([result.scope, result.targetScope, result.profileId, result.nodeId, result.cwd], [scope, targetScope, undefined, undefined, undefined])
  const ref = result.reference
  assert.doesNotMatch(JSON.stringify(ref), /Planning|design|web|temporary/)
  for (const id of [undefined, null, 'alpha']) assert.equal((await h.receive(4, ref, id)).action, 'block')
  assert.equal((await h.receive(2, ref, 'beta')).action, 'block')
  assert.equal((await h.receive(4, { ...ref, label: 'Planning' }, 'beta')).action, 'block')
  assert.deepEqual(h.joins, [])
  assert.equal((await h.receive(4, ref, 'beta')).action, 'transform')
  assert.deepEqual(h.joins, [4])
  assert.doesNotMatch((await h.resolve(4, ref)).content, /conversation:1|Planning|design|web|temporary/)
  h.other.archived = true
  await assertRejectsCode(() => h.resolve(4, ref), 'scope_archived')
  h.other.archived = false
  h.members.set(4, h.group)
  await assertRejectsCode(() => h.resolve(4, ref), 'discussion_source_changed')
  h.members.set(4, h.other)
  h.members.delete(1)
  await assertRejectsCode(() => h.resolve(4, ref), 'discussion_source_changed')
})
