import assert from 'node:assert/strict'
import { test } from 'vitest'
import { registerConversationQueries, type ConversationActivity } from '../src/collaboration/activity.js'
import { COLLABORATION_CAPABILITY_ID, COLLABORATION_PLUGIN_ID as pluginId, type Collaboration } from '../src/collaboration/contracts.js'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, WORKFLOW_PLUGIN_ID, type ConversationActivityCapability } from '../src/contracts.js'
import { registerProjectQueries } from '../src/projects/activity.js'
import { PROJECTS_PLUGIN_ID, type ProjectActivity } from '../src/projects/contracts.js'
import { assertRejectsCode, makeConversationSummary, openPluginHostHarness } from './helpers/plugin-test-env.js'

test('queries with explicit roots require a bounded set of existing roots, including when a filter narrows it', async t => {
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

test('全局活动按需处理、未读完成、运行排序，包含静默执行并排除已归档和空闲会话', async t => {
  const { host } = await openPluginHostHarness(t, {
    seedConversations: [
      makeConversationSummary({ id: 1, status: 'done', unread: true }),
      makeConversationSummary({ id: 2, status: 'working', parentConversationId: 1 }),
      makeConversationSummary({ id: 3, status: 'done', unread: true, quiet: true }),
      makeConversationSummary({ id: 10, status: 'working', ownedBy: 'helmx' }),
      makeConversationSummary({ id: 4, status: 'done', unread: false }),
      makeConversationSummary({ id: 5, status: 'working', quiet: true }),
      makeConversationSummary({ id: 6, status: 'done', unread: true, tags: ['helmx:archived'] }),
      makeConversationSummary({ id: 7, ownedBy: 'helmx', tags: ['consult'], status: 'working' }),
      makeConversationSummary({ id: 8, ownedBy: 'helmx', tags: ['consult'], status: 'working' }),
      makeConversationSummary({ id: 9, parentConversationId: 8, pendingAskCount: 1 }),
    ], plugins: [{ id: pluginId, definePlugin: registerConversationQueries }],
  })
  const query = (opts = {}) => host.invokeAction(pluginId, 'activity', { range: 'global', ...opts }) as Promise<ConversationActivity>
  const { items, unavailable } = await query()
  assert.deepEqual(items.map(i => [i.conversation.id, i.bucket, i.targetConversationId]), [
    [8, 'needs_attention', 9], [3, 'unread_done', 3], [5, 'running', 5], [1, 'running', 1],
  ])
  assert.ok(items[1]?.conversation.unread && items[3]?.conversation.unread)
  assert.ok(unavailable.includes(WORKFLOW_PLUGIN_ID))
  for (let offset = 0; offset <= items.length; offset++) {
    const page = await query({ limit: 1, offset })
    assert.equal(page.total, items.length)
    assert.deepEqual(page.items, items.slice(offset, offset + 1))
  }
  await assertRejectsCode(() => query({ conversationIds: [1] }), 'validation_error')
})

test('quiet turns keep requests, existing unread results and real executions across activity scopes', async t => {
  const wake = { status: 'working' as const, quiet: true as const, doing: 'Internal review', assistantText: 'Internal body' }
  const { host, conversations } = await openPluginHostHarness(t, {
    seedConversations: [
      makeConversationSummary({ id: 1, ...wake }), makeConversationSummary({ id: 2, ...wake, unread: true }),
      makeConversationSummary({ id: 3, ...wake, pendingAskCount: 1 }), makeConversationSummary({ id: 4, ...wake, status: 'error', lastError: 'Failed' }),
      makeConversationSummary({ id: 5, ...wake }), makeConversationSummary({ id: 6, ...wake, parentConversationId: 1 }),
      makeConversationSummary({ id: 7, ...wake, contextUsage: { tokens: 2400, compacting: true } }),
    ], plugins: [
      { id: pluginId, definePlugin: registerConversationQueries },
      { id: WORKFLOW_PLUGIN_ID, definePlugin(ctx) {
        ctx.provide<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID, {
          activityDocs: [],
          active: () => [
            { conversationId: 1, execution: { kind: 'swarm', id: 'group', title: 'Group', status: 'idle' } },
            { conversationId: 5, execution: { kind: 'workflow', id: 'build', title: 'Build', status: 'running' } },
          ],
        })
      } },
    ],
  })
  const read = async (input: object) => {
    const { items } = await host.invokeAction(pluginId, 'activity', input) as ConversationActivity
    assert.doesNotMatch(JSON.stringify(items), /Internal review|Internal body/)
    return Object.fromEntries(items.map(i => [i.conversation.id, i.bucket]))
  }
  const visible = { 1: 'running', 2: 'running', 3: 'needs_attention', 4: 'needs_attention', 5: 'running', 7: 'running' }
  assert.deepEqual(await read({ range: 'global' }), visible)
  assert.deepEqual(await read({ conversationIds: [1, 2, 3, 4, 5, 7] }), visible)
  assert.equal(conversations.get(1)?.doing, 'Internal review')
})

test('activity aggregates execution descendants once and excludes forks', async t => {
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
          activityDocs: [],
          active(ids) {
            calls.push([...ids].sort((a, b) => a - b))
            return [9, 10].map(id => ({ conversationId: id, execution: { kind: 'workflow', id: String(id), title: 'SECRET', status: 'running' } }))
          },
        })
      } },
      { id: pluginId, definePlugin(ctx) {
        ctx.provide<Collaboration>(COLLABORATION_CAPABILITY_ID, {
          needsAttention: () => false,
          pending: () => false,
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
    [1, 'needs_attention', 8], [2, 'running', 2], [6, 'idle', 6], [5, 'idle', 5], [4, 'idle', 4], [3, 'idle', 3],
  ])
  assert.equal(page.items[5]!.report?.summary, '***')
  assert.ok(page.items.every(i => !Object.hasOwn(i, 'membership')))
  assert.deepEqual(page.items.flatMap(i => i.executions.map(e => [e.id, e.title])), [['9', '***']])
  assert.deepEqual((await query({ offset: 2, limit: 2 })).items, page.items.slice(2, 4))
  const preview = await query({ previewLimit: 1, offset: 1 })
  assert.equal(preview.total, 2)
  assert.deepEqual(preview.items.map(i => i.conversation.id), [2])
  conversations.get(8)!.pendingAskCount = 0
  assert.equal((await query({ rootId: 1 })).items[0]!.targetConversationId, 7)
  Object.assign(conversations.get(8)!, { status: 'error', updatedAt: 20 })
  assert.equal((await query({ rootId: 1 })).items[0]!.targetConversationId, 8)
  assert.deepEqual(calls.at(-1), [1, 7, 8])
  assert.equal((await query({ rootId: 10 })).total, 0)
  assert.equal((await query({ conversationIds: [10] })).items[0]!.targetConversationId, 10)
})

test('项目、全局和指定查询共享四态顺序、分页和预览', async t => {
  const project = { id: 'alpha', name: 'Alpha', resources: [], createdAt: 1, updatedAt: 1 }
  const ids = [1, 2, 3, 4]
  const { host } = await openPluginHostHarness(t, {
    seedConversations: [
      makeConversationSummary({ id: 1, status: 'working', quiet: true, unread: true, doing: 'Private', updatedAt: 1 }),
      makeConversationSummary({ id: 2, status: 'done', unread: true, updatedAt: 50 }),
      makeConversationSummary({ id: 3, status: 'working', unread: true, updatedAt: 5 }),
      makeConversationSummary({ id: 4, updatedAt: 100 }),
    ],
    plugins: [
      { id: pluginId, definePlugin(ctx) {
        ctx.provide<Collaboration>(COLLABORATION_CAPABILITY_ID, {
          needsAttention: (id, scope) => id === 3 && (!scope || scope.id === project.id),
          pending: () => false, latest: () => undefined,
        })
        registerConversationQueries(ctx)
      } },
      { id: PROJECTS_PLUGIN_ID, definePlugin(ctx) {
        registerProjectQueries(ctx, {
          members: () => ids, membership: () => ({ projectId: project.id, joinedAt: 1, generation: 1 }),
          require: () => project, resolve: () => project, list: () => [project],
        })
      } },
    ],
  })
  const order = [[3, 'needs_attention'], [2, 'unread_done'], [1, 'running'], [4, 'idle']]
  for (const [plugin, options] of [[pluginId, { conversationIds: ids }], [pluginId, { range: 'global' }], [PROJECTS_PLUGIN_ID, { projectId: project.id }]] as const) {
    const query = async (page = {}) => {
      const result = await host.invokeAction(plugin, 'activity', { ...options, ...page }) as ConversationActivity
      assert.doesNotMatch(JSON.stringify(result), /Private/)
      return { total: result.total, rows: result.items.map(i => [i.conversation.id, i.bucket]) }
    }
    const rows = 'range' in options ? order.slice(0, 3) : order
    assert.deepEqual(await query(), { total: rows.length, rows })
    assert.deepEqual(await query({ offset: 1, limit: 2 }), { total: rows.length, rows: rows.slice(1, 3) })
    assert.deepEqual(await query({ previewLimit: 1 }), { total: 2, rows: rows.slice(0, 2) })
  }
})

test('projects request only their own reports and keep serving activity after collaboration is disabled', async t => {
  const project = { id: 'alpha', name: 'Alpha', resources: [], createdAt: 1, updatedAt: 1 }
  let attention = false, reads = 0
  let kind: 'blocked' | 'result' = 'blocked'
  const { host } = await openPluginHostHarness(t, {
    seedConversations: [makeConversationSummary({ status: 'working', quiet: true, unread: true, doing: 'Private' })],
    plugins: [
      { id: pluginId, definePlugin(ctx) {
        ctx.provide<Collaboration>(COLLABORATION_CAPABILITY_ID, {
          needsAttention: () => attention,
          pending: () => false,
          latest: (_, scope) => {
            reads++
            return scope?.pluginId === PROJECTS_PLUGIN_ID && scope.id === project.id
              ? { kind, summary: 'alpha', createdAt: 1 } : { kind: 'result', summary: 'other', createdAt: 2 }
          },
        })
        registerConversationQueries(ctx)
      } },
      { id: PROJECTS_PLUGIN_ID, definePlugin(ctx) {
        registerProjectQueries(ctx, {
          members: () => [1], membership: () => ({ projectId: project.id, joinedAt: 1, generation: 1 }),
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
  assert.deepEqual(item.membership, { projectId: project.id, joinedAt: 1, generation: 1 })
  assert.equal(item.report?.summary, 'alpha')
  assert.equal(item.bucket, 'running')
  assert.equal(item.conversation.doing, undefined)
  assert.equal(general.items[0]?.bucket, 'running')
  const global = await host.invokeAction(pluginId, 'activity', { range: 'global' }) as ConversationActivity
  assert.deepEqual(global, general)
  const preview = () => host.invokeAction(PROJECTS_PLUGIN_ID, 'activity', { projectId: project.id, previewLimit: 3 }) as Promise<ProjectActivity>
  reads = 0
  assert.equal((await preview()).items[0]?.report, undefined)
  assert.equal(reads, 0)
  attention = true
  assert.equal((await preview()).items[0]?.report?.summary, 'alpha')
  kind = 'result'
  assert.equal((await preview()).items[0]?.report, undefined)
  await host.disable(pluginId)
  const plain = (await query('activity')).items[0]!
  assert.equal(plain.bucket, 'running')
  assert.ok(!('report' in plain))
  assert.deepEqual(plain.membership, item.membership)
})
