import assert from 'node:assert/strict'
import { test } from 'vitest'
import { registerConversationQueries, type ConversationActivity } from '../src/collaboration/activity.js'
import { COLLABORATION_CAPABILITY_ID, COLLABORATION_PLUGIN_ID as pluginId, type Collaboration } from '../src/collaboration/contracts.js'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, WORKFLOW_PLUGIN_ID, type ConversationActivityCapability } from '../src/contracts.js'
import { registerProjectQueries } from '../src/projects/activity.js'
import { PROJECTS_PLUGIN_ID, type ProjectActivity } from '../src/projects/contracts.js'
import { assertRejectsCode, makeConversationSummary, openPluginHostHarness } from './helpers/plugin-test-env.js'

test('both queries require a bounded explicit set of existing roots, including when a filter narrows it', async t => {
  const { host } = await openPluginHostHarness(t, {
    seedConversations: [makeConversationSummary(), makeConversationSummary({ id: 2, parentConversationId: 1 })],
    plugins: [{ id: pluginId, definePlugin: registerConversationQueries }],
    backend: { async listArtifacts() { assert.fail('invalid roots must fail before reading any files') } },
  })
  const actions = host.listActions().filter(a => a.pluginId === pluginId)
  assert.deepEqual(actions.map(a => a.id).sort(), ['activity', 'artifacts'])
  for (const action of actions) {
    assert.equal(action.visibility, 'public')
    assert.ok(action.readOnly && action.idempotent && action.exposeToPrompt === false)
    const query = (input: object) => host.invokeAction(pluginId, action.id, input, { conversationId: 1 })
    for (const conversationIds of [[], [0], [1, -1], [1.1], ['1'], [Number.MAX_SAFE_INTEGER + 1], Array(501).fill(1)]) {
      await assertRejectsCode(() => query({ conversationIds }), 'validation_error')
    }
    for (const input of [{}, { projectId: 'p', conversationIds: [1] }, { conversationIds: [1], offset: -1 }, { conversationIds: [1], limit: 0 }]) {
      await assertRejectsCode(() => query(input), 'validation_error')
    }
    const filter = action.id === 'activity' ? { rootId: 1 } : { q: 'missing' }
    await assertRejectsCode(() => query({ conversationIds: [1, 2], ...filter }), 'conversation_scope_violation', 403)
    await assertRejectsCode(() => query({ conversationIds: [1, 99], ...filter }), 'not_found', 404)
  }
})

test('activity aggregates execution descendants once, excludes forks and orders attention before running and tracking', async t => {
  const calls: number[][] = []
  const { host, conversations } = await openPluginHostHarness(t, {
    seedConversations: [
      ...[1, 2, 3, 4, 5, 6].map(id => makeConversationSummary({ id, updatedAt: id })),
      makeConversationSummary({ id: 7, parentConversationId: 1, status: 'error' }),
      makeConversationSummary({ id: 8, parentConversationId: 7, pendingAskCount: 1 }),
      makeConversationSummary({ id: 9, parentConversationId: 2 }),
      makeConversationSummary({ id: 10, forkedFrom: { conversationId: 2 }, pendingAskCount: 1 }),
    ],
    redact: text => text.replaceAll('SECRET', '***'),
    plugins: [
      { id: WORKFLOW_PLUGIN_ID, definePlugin(ctx) {
        ctx.provide<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID, {
          active(ids) {
            calls.push([...ids].sort((a, b) => a - b))
            return [9, 10].map(id => ({ conversationId: id, execution: { kind: 'workflow', id: String(id), title: 'SECRET', status: 'running' } }))
          },
        })
      } },
      { id: pluginId, definePlugin(ctx) {
        ctx.provide<Collaboration>(COLLABORATION_CAPABILITY_ID, {
          pending: () => false, pendingMain: () => false, instruction: () => undefined,
          tracking: id => id === 1 || id === 6 ? 'resolved' : id === 5 ? undefined : 'open',
          latest: id => id === 2 || id === 3 ? { kind: 'blocked', summary: 'SECRET', createdAt: 1 } : undefined,
        })
        registerConversationQueries(ctx)
      } },
    ],
  })
  const query = (input = {}) => host.invokeAction(pluginId, 'activity', { conversationIds: [1, 2, 3, 4, 5, 6, 1], ...input }) as Promise<ConversationActivity>
  const page = await query()
  assert.deepEqual(calls, [[1, 2, 3, 4, 5, 6, 7, 8, 9]])
  assert.deepEqual(page.unavailable, ['builtin:swarm'])
  assert.equal(page.total, 6)
  assert.deepEqual(page.items.map(i => [i.conversation.id, i.bucket, i.targetConversationId]), [
    [3, 'attention', 3], [1, 'attention', 8], [2, 'running', 2], [4, 'tracking', 4], [5, 'recent', 5], [6, 'resolved', 6],
  ])
  assert.equal(page.items[0]!.report?.summary, '***')
  assert.equal(page.items[0]!.tracking, 'open')
  assert.ok(page.items.every(i => !Object.hasOwn(i, 'membership')))
  assert.deepEqual(page.items.flatMap(i => i.executions.map(e => [e.id, e.title])), [['9', '***']])
  assert.deepEqual((await query({ offset: 2, limit: 2 })).items, page.items.slice(2, 4))
  const preview = await query({ previewLimit: 1, offset: 1 })
  assert.equal(preview.total, 2)
  assert.deepEqual(preview.items.map(i => i.conversation.id), [5])
  conversations.get(8)!.pendingAskCount = 0
  assert.equal((await query({ rootId: 1 })).items[0]!.targetConversationId, 7)
  assert.deepEqual(calls.at(-1), [1, 7, 8])
  assert.equal((await query({ rootId: 10 })).total, 0)
  assert.equal((await query({ conversationIds: [10] })).items[0]!.targetConversationId, 10)
})

test('projects request only their own reports and keep serving activity after collaboration is disabled', async t => {
  const project = { id: 'alpha', name: 'Alpha', resources: [], createdAt: 1, updatedAt: 1 }
  const { host } = await openPluginHostHarness(t, {
    seedConversations: [makeConversationSummary()],
    plugins: [
      { id: pluginId, definePlugin(ctx) {
        ctx.provide<Collaboration>(COLLABORATION_CAPABILITY_ID, {
          pending: () => false, pendingMain: () => false, instruction: () => undefined, tracking: () => 'open',
          latest: (_, scope) => scope?.pluginId === PROJECTS_PLUGIN_ID && scope.id === project.id
            ? { kind: 'blocked', summary: 'alpha', createdAt: 1 } : { kind: 'result', summary: 'other', createdAt: 2 },
        })
        registerConversationQueries(ctx)
      } },
      { id: PROJECTS_PLUGIN_ID, definePlugin(ctx) {
        registerProjectQueries(ctx, {
          members: () => [1], membership: () => ({ projectId: project.id, joinedAt: 1 }),
          require: () => project, resolve: () => project, list: () => [project],
        })
      } },
    ],
  })
  const query = (action: string) => host.invokeAction(PROJECTS_PLUGIN_ID, action, { projectId: project.id }) as Promise<ProjectActivity>
  const general = await host.invokeAction(pluginId, 'activity', { conversationIds: [1] }) as ConversationActivity
  assert.equal(general.items[0]!.report?.summary, 'other')
  const page = await query('activity')
  assert.deepEqual(await query('conversations'), page)
  const item = page.items[0]!
  assert.deepEqual(item.membership, { projectId: project.id, joinedAt: 1 })
  assert.equal(item.report?.summary, 'alpha')
  assert.equal(item.bucket, 'attention')
  assert.ok('tracking' in item && item.tracking === 'open')
  await host.disable(pluginId)
  const plain = (await query('activity')).items[0]!
  assert.equal(plain.bucket, 'recent')
  assert.ok(!('tracking' in plain) && !('report' in plain))
  assert.deepEqual(plain.membership, item.membership)
})
