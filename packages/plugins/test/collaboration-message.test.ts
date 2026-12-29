import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import {
  ARCHIVED_TAG, HelmxError, s, type ConversationSubmissionInfo, type ConversationSummary, type HelmxAgentReportOptions,
  type PluginDefinition, type ScopedNodeFs,
} from '@helmx/protocol'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, CONVERSATION_SPAWN_GUARD_CAPABILITY_ID, WORKTREE_PLUGIN_ID, type ConversationExecution } from '../src/contracts.js'
import { createSerialQueue } from '../src/shared-helpers.js'
import {
  COLLABORATION_PLUGIN_ID, COLLABORATION_SCOPE_CAPABILITY_ID,
  type CollaborationScope, type ScopeProvider,
} from '../src/collaboration/contracts.js'
import { registerMessages } from '../src/collaboration/messages.js'
import type { MessageReceipt, MessagePage, RelationPage } from '../src/collaboration/message-contracts.js'
import { assertRejectsCode, makeConversationSummary, MemoryKvStore, MemorySessionDocStore, openPluginHostHarness } from './helpers/plugin-test-env.js'

const scope = { pluginId: 'test:scope', id: 'example' }
const peer = (id: number, patch: Partial<ConversationSummary> = {}) => makeConversationSummary({ id, cwd: '/repo', nodeId: 'remote', ...patch })
const request = { text: 'review', requestId: 'r1', targetConversationId: 2 }
type Delivery = { id: number; text: string; opts: HelmxAgentReportOptions & { whenPendingAsk?: string; expectedStateSeq?: number } }

function fixture(t: Pick<TestContext, 'onTestFinished'>) {
  const group: CollaborationScope = {
    id: scope.id, defaultProfileId: 'reviewer', defaultWorkspaceId: 'repo',
    workspaces: [{ id: 'repo', nodeId: 'remote', cwd: '/repo/app' }],
  }
  const members = new Map([1, 2, 3, 4].map(id => [id, group]))
  const groups = new Map([[group.id, group]])
  const executions: ConversationExecution[] = []
  const samples: number[][] = []
  const kv = new MemoryKvStore({ defaultListLimit: 1 })
  const sessionDocs = new MemorySessionDocStore()
  const submissions = new Map<string, ConversationSubmissionInfo>()
  const sent: Delivery[] = []
  const queue = createSerialQueue()
  let locked = false
  const store: ScopeProvider = {
    directoryDoc: 'directory', rootScopeId: id => members.get(id)?.id,
    get: id => groups.get(id),
    resolve: id => members.get(id),
    async attach(pid, id) { assert.ok(locked); const project = groups.get(pid); assert.ok(project); members.set(id, project) },
    exclusive: fn => queue.enqueue(async () => { locked = true; try { return await fn() } finally { locked = false } }),
  }
  const options = {
    guard: false, failLookup: false, missingPath: false, onCanonicalRoot: () => {},
    withdraw: async (_id: number, _submissionId: number): Promise<'withdrawn' | 'already_placed'> => assert.fail('Unexpected withdrawal'),
    before: async (_delivery: Delivery) => {}, after: async (_delivery: Delivery) => {},
  }
  let conversations = new Map([peer(1), peer(2), peer(3), peer(4, { parentConversationId: 1 }), peer(5)].map(c => [c.id, c]))
  const worktrees = new Map<number, string>()
  const provider: PluginDefinition = {
    id: WORKTREE_PLUGIN_ID, version: '1.0.0', definePlugin(ctx) {
      ctx.provide(CONVERSATION_ACTIVITY_CAPABILITY_ID, { activityDocs: ['runs'], active: (ids: ReadonlySet<number>) => {
        samples.push([...ids])
        return executions.map(execution => ({ conversationId: execution.source?.conversationId ?? 2, execution }))
      } })
      ctx.provide(CONVERSATION_SPAWN_GUARD_CAPABILITY_ID, {
        assertCanSpawn(id: number) { if (options.guard) throw new HelmxError('spawn_denied', `guard ${id}`, 409) },
      })
      ctx.action({
        id: 'worktree_attach_current', description: 'Attach a test worktree', inputSchema: s.object({}), outputSchema: s.anyObject(),
        handler(_, { conversationId }) {
          const c = conversations.get(conversationId!)!
          const path = worktrees.get(c.id) ?? `/trees/${c.id}`
          worktrees.set(c.id, path)
          c.cwd = path
          return { nodeId: c.nodeId, path, worktreeId: `${c.nodeId}:${path}` }
        },
      })
    },
  }
  async function boot(withScope = true) {
    let changes = 0
    let coordination!: ReturnType<typeof registerMessages>
    const h = await openPluginHostHarness(t, {
      kv, sessionDocs, seedConversations: [...conversations.values()], seedProfiles: [{ id: 'assistant' }, { id: 'reviewer' }], onlineNodes: new Set(['remote']),
      backend: {
        scopedFs: ({ rootPath }) => ({ canonicalRoot: async () => {
          options.onCanonicalRoot()
          if (options.missingPath) throw new HelmxError('not_a_directory', 'bad cwd', 400)
          return rootPath
        } }) as ScopedNodeFs,
        async getConversationSubmission(id, key) {
          if (options.failLookup) throw new Error('lookup failed')
          return submissions.get(`${id}/${key}`)
        },
      },
      plugins: [provider, ...(withScope ? [{
        id: scope.pluginId, version: '1.0.0', definePlugin(ctx) { ctx.provide(COLLABORATION_SCOPE_CAPABILITY_ID, store) },
      } satisfies PluginDefinition] : []), {
        id: COLLABORATION_PLUGIN_ID, version: '1.0.0', definePlugin(ctx) {
          coordination = registerMessages({ ...ctx, host: {
            ...ctx.host,
            async invokeAction(plugin, action, input, context) {
              if (plugin === 'core:conversations' && action === 'withdraw') {
                const { conversationId, submissionId } = input as { conversationId: number; submissionId: number }
                return { status: await options.withdraw(conversationId, submissionId) }
              }
              if (plugin === 'core:conversations' && action === 'entry') {
                const { conversationId, entryId } = input as { conversationId: number; entryId: number }
                assert.equal(conversationId, 2)
                assert.ok([10, 23].includes(entryId))
                return { id: entryId, kind: 'pi.assistant' }
              }
              return ctx.host.invokeAction(plugin, action, input, context)
            },
            async deliverAgentReport(id, text, opts) {
              if (withScope && ctx.consume(COLLABORATION_SCOPE_CAPABILITY_ID).length) assert.ok(locked)
              const { assertBeforeCommit, ...payload } = opts
              const delivery: Delivery = { id, text, opts: structuredClone(payload) }
              assert.equal(delivery.opts.whenPendingAsk, 'reject')
              assert.equal(delivery.opts.expectedStateSeq, conversations.get(id)?.stateChangeSeq)
              await options.before(delivery)
              assert.ok(assertBeforeCommit)
              assertBeforeCommit()
              const key = `${id}/${opts.requestId}`
              assert.ok(!submissions.has(key), 'already admitted input was resubmitted')
              sent.push(delivery)
              submissions.set(key, { id: sent.length, requestId: opts.requestId, status: 'placed' })
              await options.after(delivery)
            },
          } }, () => changes++)
        },
      }],
    })
    conversations = h.conversations
    await h.host.start()
    await h.host.reconcile()
    const deleted = (conversationId: number) => h.dispatchEvent('conversation.deleted', { type: 'conversation.deleted', conversationId })
    const invoke = (action: string, input: unknown, conversationId?: number) => h.host.invokeAction(COLLABORATION_PLUGIN_ID, action, input, { conversationId })
    return {
      ...h, coordination, invoke, changes: () => changes,
      query: (input: object = {}, id = 1) => invoke('messages', input, id) as Promise<MessagePage>,
      relations: (conversationId = 1, peerConversationId = 2, page: object = {}) =>
        invoke('relations', { conversationId, peerConversationId, ...page }) as Promise<RelationPage>,
      read: (messageId: string, conversationId = 1) => invoke('mark_result_read', { conversationId, messageId }),
      send: (input: object = request, id = 1) => invoke('send', input, id) as Promise<MessageReceipt>,
      reply: (replyTo: string, text = 'Verified', extra: object = {}, id = 2) => invoke('send', { replyTo, intent: 'result', text, requestId: `result-${replyTo}`, ...extra }, id) as Promise<MessageReceipt>,
      remove(id: number) {
        h.conversations.delete(id)
        return deleted(id)
      },
      directoryChanged: () => h.dispatchEvent('plugin.doc.updated', { doc: { pluginId: scope.pluginId, name: 'directory' } }),
      upsert: (id: number, patch: Partial<ConversationSummary>) => {
        const conversation = Object.assign(conversations.get(id)!, patch)
        return h.dispatchEvent('conversation.upsert', { type: 'conversation.upsert', conversation })
      },
      settle: (id: number, inputId: string, outcome: 'completed' | 'failed' = 'completed') => h.host.runHook('turn_settled', {
        conversation: conversations.get(id)!, inputs: [{ id: inputId, origin: 'agent', text: 'x', meta: { renderer: 'collaboration:message' }, createdAt: 2 }],
        outcome, assistantText: 'private content', settledAt: Date.now() - 31000,
      }),
    }
  }
  async function restart(previous: { host: { dispose(): Promise<void> } }, withScope = true) {
    await previous.host.dispose()
    return boot(withScope)
  }
  return { boot, restart, group, groups, members, executions, samples, store, submissions, sent, options, kv, worktrees, drain: queue.drain }
}

type MessageFixture = ReturnType<typeof fixture>
type MessageHost = Awaited<ReturnType<MessageFixture['boot']>>
const messageTest = test.extend<{ f: MessageFixture; h: MessageHost; standalone: MessageHost }>({
  f: async ({ onTestFinished }, provide) => provide(fixture({ onTestFinished })),
  h: async ({ f }, provide) => provide(await f.boot()),
  standalone: async ({ f }, provide) => provide(await f.boot(false)),
})

messageTest('stale source scope refuses delivery before creating or sending to a peer', async ({ f, h }) => {
  const input = { text: 'Delegate', requestId: 'draft' }
  for (const expectedScope of [null, { ...scope, id: 'old' }, { ...scope, pluginId: 'other' }]) {
    await assertRejectsCode(() => h.send({ ...input, expectedScope }), 'message_scope_changed', 409)
  }
  f.members.delete(1)
  await assertRejectsCode(() => h.send({ ...input, expectedScope: scope }), 'message_scope_changed', 409)
  assert.equal(h.createdConversations.length, 0)
  assert.equal((await h.query()).total, 0)
  assert.deepEqual(f.sent, [])
  await h.send({ ...input, expectedScope: null })
  assert.equal(h.createdConversations.length, 1)
  assert.equal(f.sent.length, 1)
})

messageTest('membership changing during peer preparation leaves no creation intent or peer', async ({ f, h }) => {
  const input = { text: 'Delegate', requestId: 'draft', expectedScope: scope }
  f.options.onCanonicalRoot = () => { f.members.delete(1) }
  await assertRejectsCode(() => h.send(input), 'message_scope_changed', 409)
  assert.equal(h.createdConversations.length, 0)
  assert.equal((await h.query()).total, 0)
  assert.deepEqual(f.sent, [])
  f.options.onCanonicalRoot = () => {}
  f.members.set(1, f.group)
  const task = await h.send(input)
  assert.deepEqual(task.targetScope, scope)
  assert.equal(h.createdConversations.length, 1)
})

messageTest('复用会话只命名消息，重启重试不改会话名，改标题或省略原标题均冲突', async ({ h, f }) => {
  await h.upsert(2, { title: '长期维护' })
  const input = { ...request, title: '统一会话状态', text: '核对状态来源并补充测试' }
  const result = await h.send(input)
  assert.equal(h.conversations.get(2)?.title, '长期维护')
  assert.equal(h.updateCalls.length, 0)
  const resumed = await f.restart(h)
  assert.deepEqual(await resumed.send(input), result)
  await assertRejectsCode(() => resumed.send({ ...input, title: '核对状态' }), 'request_id_conflict', 409)
  await assertRejectsCode(() => resumed.send({ ...request, text: input.text }), 'request_id_conflict', 409)
  assert.equal((await resumed.query({ messageId: result.messageId })).items[0]?.title, input.title)
  assert.equal(resumed.conversations.get(2)?.title, '长期维护')
  assert.equal(resumed.updateCalls.length, 0)
  assert.equal(f.sent.length, 1)
})

messageTest('并发重试只创建并绑定一个独立会话，配置与实际隔离回执一致', async ({ f, h }) => {
  const input = { text: 'Independent check', title: 'Build', requestId: 'make', isolation: 'worktree' }
  const [a, b] = await Promise.all([h.send(input), h.send(input)])
  assert.deepEqual(a, b)
  assert.equal(h.createdConversations.length, 1)
  assert.equal(h.createdConversations[0]?.init.profileId, 'reviewer')
  assert.equal(h.createdConversations[0]?.init.cwd, '/repo/app')
  assert.equal(f.members.get(a.targetConversationId), f.group)
  assert.equal(a.worktreeId, `remote:/trees/${a.targetConversationId}`)
  assert.equal(f.sent.length, 1)
  assert.equal(f.sent[0]?.opts.meta.messageId, a.messageId)
  assert.equal(f.sent[0]?.opts.meta.text, undefined)
})

messageTest('重启从真实提交补记发送及结果回执，重复请求不重复执行', async ({ h, f }) => {
  f.options.after = async () => { f.options.failLookup = true; throw new Error('lost response') }
  await assert.rejects(h.send(), /lookup failed/)
  f.options.failLookup = false
  const next = await f.restart(h)
  const { messageId } = await next.send()
  assert.equal(f.sent.length, 1)
  assert.equal((await next.reply(messageId)).delivery, 'pending')
  f.options.failLookup = false
  const final = await f.restart(next)
  assert.equal((await final.reply(messageId)).delivery, 'delivered')
  assert.equal(final.coordination.replyStatus(1, messageId), 'completed')
  assert.equal(f.sent.length, 2)
  assert.throws(() => h.coordination.pending(1), /no longer active/)
})

messageTest('预留目标投递失败后可显式重试，缺失的回执不能让重启重复创建会话', async ({ h, f }) => {
  f.options.before = async () => { throw new Error('network failed') }
  await assert.rejects(h.send({ text: 'Verify', requestId: 'new' }), /network failed/)
  const [row] = (await h.query()).items
  assert.ok(row?.error?.includes('network failed'))
  const next = await f.restart(h)
  assert.equal(f.sent.length, 0)
  f.options.before = async () => {}
  const result = await next.invoke('retry', { messageId: row!.messageId }, 1) as MessageReceipt
  assert.equal(result.targetConversationId, row!.targetConversationId)
  assert.equal(result.delivery, 'delivered')
  assert.equal(next.createdConversations.length, 0)
  assert.equal(f.sent.length, 1)
})

messageTest('追加形成独立消息，迟到旧回复和重复回执不满足新要求', async ({ h, f }) => {
  const a = await h.send()
  const b = await h.send({ intent: 'append', text: 'fix layout', requestId: 'fix', replyTo: a.messageId })
  assert.equal(b.rootMessageId, a.messageId)
  assert.equal(b.targetConversationId, 2)
  assert.notEqual(a.messageId, b.messageId)
  const ack = await h.reply(b.messageId, '收到', { intent: 'ack', requestId: 'ack' })
  assert.equal(ack.delivery, 'stored')
  assert.equal(h.coordination.replyStatus(1, b.messageId), 'pending')
  assert.equal(f.sent.length, 2)
  const result = await h.reply(a.messageId, '旧结果')
  assert.deepEqual(await h.reply(a.messageId, '旧结果'), result)
  assert.equal((await h.reply(a.messageId, '旧结果', { requestId: 'duplicate' })).delivery, 'stored')
  assert.equal(h.coordination.replyStatus(1, a.messageId), 'completed')
  assert.equal(h.coordination.replyStatus(1, b.messageId), 'pending')
  assert.equal(h.coordination.replyStatus(3, a.messageId), 'unavailable')
  assert.deepEqual((await h.query({ waiting: true })).items.map(r => r.messageId), [b.messageId])
  await h.reply(b.messageId, '新结果')
  assert.equal(h.coordination.latest(2)?.summary, '新结果')
  assert.deepEqual((await h.query({ rootMessageId: a.messageId, intent: 'result' })).items.map(r => r.replyTo), [b.messageId, a.messageId, a.messageId])
  assert.equal(f.sent.length, 4)
})

messageTest('迟到回复只关联原消息，重启后最新摘要仍属于追加', async ({ h, f }) => {
  const a = await h.send()
  const b = await h.send({ intent: 'append', text: 'fix', requestId: 'fix', replyTo: a.messageId })
  await h.reply(b.messageId, '最新结论')
  assert.equal((await h.query({ waiting: true })).total, 0)
  assert.equal(h.coordination.pending(2), false)
  assert.equal(h.coordination.replyStatus(1, a.messageId), 'unavailable')
  await h.reply(a.messageId, '早期结论')
  assert.equal(h.coordination.replyStatus(1, a.messageId), 'completed')
  const next = await f.restart(h)
  assert.equal(next.coordination.latest(2)?.summary, '最新结论')
  assert.equal((await next.query({ replyTo: a.messageId, intent: 'result' })).items[0]?.text, '早期结论')
})

messageTest('附件读取失败不抵消有效回复，换号后成功送达', async ({ h, f }) => {
  const { messageId } = await h.send()
  await assertRejectsCode(() => h.reply(messageId, '结果', { expectedScope: scope, attachments: ['missing'] }), 'not_found')
  const next = await f.restart(h)
  assert.equal(next.coordination.latest(2), undefined)
  assert.equal((await next.query({ messageId })).items[0]?.replyMessageId, undefined)
  const valid = await next.reply(messageId, '结果', { requestId: 'valid' })
  assert.equal(valid.delivery, 'delivered')
  assert.equal(next.coordination.replyStatus(1, messageId), 'completed')
  assert.equal((await next.query({ messageId })).items[0]?.replyMessageId, valid.messageId)
  assert.equal(f.sent.length, 2)
})

messageTest('失败回复不阻止执行结束后的缺失通知', async ({ h, f }) => {
  const row = await h.send()
  await assertRejectsCode(() => h.reply(row.messageId, '结果', { expectedScope: scope, attachments: ['missing'] }), 'not_found')
  await h.settle(2, row.inputId!)
  assert.equal(f.sent[1]?.opts.meta.intent, 'blocked')
  assert.equal(h.coordination.replyStatus(1, row.messageId), 'completed')
})

messageTest('接管前核实响应丢失的投递，只有真正收到结果的一方可以完成等待', async ({ h, f }) => {
  const { messageId } = await h.send()
  f.options.after = async () => { f.options.failLookup = true; throw new Error('ambiguous') }
  assert.equal((await h.reply(messageId)).delivery, 'pending')
  f.options.failLookup = false
  await assertRejectsCode(() => h.invoke('takeover', {
    messageId, expectedReplyConversationId: 1, expectedHandoffVersion: 0, targetConversationId: 3, targetScope: scope,
  }, 3), 'message_conflict')
  const next = await f.restart(h)
  assert.equal(next.coordination.replyStatus(1, messageId), 'completed')
  assert.equal(next.coordination.replyStatus(3, messageId), 'unavailable')
  assert.equal((await next.query({ intent: 'result' }, 3)).total, 0)
  assert.deepEqual(f.sent.map(d => d.id), [2, 1])
})

messageTest('收件人删除后暂存的附件留在原记录，释放项目占用，接管不转发材料', async ({ h, f }) => {
  const { messageId } = await h.send()
  await h.upsert(1, { status: 'working' })
  const file = await h.backend.createArtifact!(2, { name: 'private.txt', bytes: Buffer.from('private') })
  const reply = await h.reply(messageId, '原收件人专用', { expectedScope: scope, attachments: [file.id] })
  assert.equal(reply.delivery, 'pending')
  const [before] = (await h.query({ messageId: reply.messageId }, 2)).items
  assert.ok(before?.attachments?.length)
  await h.remove(1)
  const next = await f.restart(h)
  assert.equal(next.coordination.pending(2), false)
  const [after] = (await next.query({ messageId: reply.messageId }, 2)).items
  assert.equal(after?.delivery, 'stored')
  assert.deepEqual(after.attachments, before.attachments)
  await next.invoke('takeover', { messageId, expectedReplyConversationId: 1, expectedHandoffVersion: 0, targetConversationId: 3, targetScope: scope }, 3)
  assert.equal(next.coordination.replyStatus(3, messageId), 'pending')
  assert.equal((await next.query({ intent: 'result' }, 3)).total, 0)
  assert.deepEqual(f.sent.map(d => d.id), [2])
  await next.invoke('stop_waiting', { messageId }, 3)
  assert.equal(next.coordination.pending(2), false)
})

messageTest('五条独立请求，发起会话忙且重启，空闲后只入队一批并分别确认', async ({ h, f }) => {
  await h.upsert(1, { status: 'working' })
  const ids: string[] = []
  for (let i = 0; i < 5; i++) {
    const row = await h.send({ ...request, requestId: `send-${i}` })
    const reply = await h.reply(row.messageId)
    assert.equal(reply.delivery, 'pending')
    ids.push(reply.messageId)
  }
  const next = await f.restart(h)
  assert.equal(f.sent.length, 5)
  assert.equal((await next.relations()).items[0]?.unreadCount, 0)
  await assertRejectsCode(() => next.read(ids[0]!), 'message_conflict')
  await next.upsert(1, { status: 'done' })
  await next.upsert(1, { status: 'idle' })
  await f.drain()
  assert.equal(f.sent.length, 6)
  const batch = f.sent.at(-1)!
  assert.equal(batch.opts.quiet, true)
  assert.equal(batch.opts.meta.renderer, 'collaboration:batch')
  assert.deepEqual(new Set(batch.opts.meta.messageIds as string[]), new Set(ids))
  const results = await next.query({ intent: 'result' })
  assert.equal(results.total, 5)
  assert.ok(results.items.every(r => r.inputId === batch.opts.requestId && r.delivery === 'delivered' && r.unread))
  const before = next.changes()
  const reads = await Promise.all([next.read(ids[0]!), next.read(ids[0]!), next.read(ids[2]!)])
  assert.deepEqual(reads[0], { read: true, messageId: ids[0] })
  assert.deepEqual(reads[0], reads[1])
  assert.equal(next.changes(), before + 2)
  const restored = await f.restart(next)
  const { items, requests } = await restored.relations()
  assert.equal(items[0]?.unreadCount, 3)
  assert.equal(items[0]?.requestCount, 5)
  assert.deepEqual(requests?.filter(r => r.unread).map(r => r.resultMessageId), [ids[4], ids[3], ids[1]])
  assert.deepEqual((await restored.query({ intent: 'result' })).items.filter(r => r.unread).map(r => r.messageId), [ids[4], ids[3], ids[1]])
  assert.ok((await restored.query({ intent: 'result' }, 2)).items.every(r => !('unread' in r)))
})

messageTest('按根分组再分页，追加继承标题，旧回复晚到不改最新消息也不产生未读', async ({ f, h }) => {
  const a = await h.send({ ...request, title: '检查构建' })
  const b = await h.send({ ...request, requestId: 'second' })
  const c = await h.send({ ...request, targetConversationId: 3, requestId: 'third' })
  const more = await h.send({ replyTo: a.messageId, intent: 'append', text: '再检查依赖', requestId: 'fix' })
  const current = await h.reply(more.messageId)
  const late = await h.reply(a.messageId)
  const ack = await h.reply(more.messageId, '收到', { requestId: 'ack', intent: 'ack' })
  const resumed = await f.restart(h)
  const overview = await resumed.invoke('relations', { conversationId: 1 }) as RelationPage
  assert.ok(!('requests' in overview))
  assert.deepEqual(overview.items.map(r => [r.conversationId, r.requestCount, r.unreadCount, r.activity]), [[2, 2, 1, 'unread_done'], [3, 1, 0, 'idle']])
  f.samples.length = 0
  const { requests, items } = await resumed.relations(1, 2, { limit: 1 })
  assert.deepEqual(items, [overview.items[0]])
  assert.deepEqual(f.samples, [[2, 1]])
  assert.deepEqual(requests, [{ rootMessageId: a.messageId, latestMessageId: current.messageId, resultMessageId: current.messageId,
    title: '检查构建', activity: 'unread_done', waiting: false, unread: true, sourceConversationId: 1, targetConversationId: 2, updatedAt: current.createdAt }])
  assert.deepEqual((await resumed.relations(1, 2, { offset: 1 })).requests?.map(r => r.rootMessageId), [b.messageId])
  assert.deepEqual((await resumed.relations(1, 3)).requests?.map(r => r.rootMessageId), [c.messageId])
  assert.deepEqual((await resumed.relations(1, 2, { limit: 0 })).requests, [])
  for (const row of [late, ack]) {
    assert.equal((await resumed.query({ messageId: row.messageId })).items[0]?.unread, undefined)
    await assertRejectsCode(() => resumed.read(row.messageId), 'message_conflict')
  }
  await resumed.read(current.messageId)
  assert.equal((await resumed.relations()).items[0]?.activity, 'idle')
})

messageTest('结果创建时仍有效，真正送达前已有新要求时不产生未读', async ({ h, f }) => {
  const a = await h.send()
  await h.upsert(1, { status: 'working' })
  const stale = await h.reply(a.messageId)
  assert.equal(stale.delivery, 'pending')
  const next = await h.send({ intent: 'append', replyTo: a.messageId, requestId: 'new', text: '补测试' })
  await h.upsert(1, { status: 'idle' })
  await f.drain()
  const reply = (await h.query({ messageId: stale.messageId })).items[0]
  assert.equal(reply?.delivery, 'delivered')
  assert.equal(reply?.unread, undefined)
  const relation = (await h.relations()).requests?.[0]
  assert.equal(relation?.latestMessageId, next.messageId)
  assert.equal(relation?.waiting, true)
  assert.equal(relation?.activity, 'idle')
})

messageTest('同根多个有效结果逐条读，追加执行与审批期间保留历史未读，旧页面确认不清新结果', async ({ h }) => {
  const first = await h.send()
  const old = await h.reply(first.messageId)
  const next = await h.send({ intent: 'append', replyTo: old.messageId, text: '修订', requestId: 'more' })
  await h.upsert(2, { status: 'working', runSubmissionIds: [next.submissionId!] })
  const active = (await h.relations()).requests?.[0]
  assert.equal(active?.activity, 'running')
  assert.equal(active?.resultMessageId, old.messageId)
  assert.equal(active?.unread, true)
  assert.equal(active?.waiting, true)
  await h.upsert(2, { status: 'blocked', pendingAskCount: 1 })
  assert.equal((await h.relations()).requests?.[0]?.attentionConversationId, 2)
  await h.upsert(2, { status: 'idle', pendingAskCount: 0, runSubmissionIds: undefined })
  const current = await h.reply(next.messageId)
  assert.equal((await h.relations()).items[0]?.unreadCount, 2)
  await h.read(old.messageId)
  const { requests, items } = await h.relations()
  assert.equal(items[0]?.unreadCount, 1)
  assert.equal(requests?.[0]?.resultMessageId, current.messageId)
  await h.upsert(2, { tags: [ARCHIVED_TAG] })
  assert.deepEqual((await h.relations()).items, [])
  await h.upsert(2, { tags: [] })
  assert.equal((await h.relations()).items[0]?.unreadCount, 1)
  await h.read(current.messageId)
  assert.equal((await h.relations()).items[0]?.activity, 'idle')
})

messageTest('只按精确输入、运行和子执行归属审批，批量采样且文本增量不触发刷新', async ({ h, f }) => {
  const a = await h.send()
  const b = await h.send({ ...request, requestId: 'second' })
  await h.send({ ...request, targetConversationId: 3, requestId: 'third' })
  const before = h.changes()
  await h.upsert(2, { status: 'working', runSubmissionIds: [b.submissionId!], quiet: true })
  assert.ok(h.changes() > before)
  const active = h.changes()
  await h.dispatchEvent('conversation.live', { live: { conversationId: 2, text: 'token' } })
  await h.upsert(5, { status: 'working' })
  assert.equal(h.changes(), active)
  assert.deepEqual((await h.relations()).requests?.map(r => r.activity), ['running', 'idle'])
  await h.upsert(2, { status: 'blocked', runSubmissionIds: [999], pendingAskCount: 1 })
  assert.deepEqual((await h.relations()).requests?.map(r => r.activity), ['idle', 'idle'])
  await h.upsert(4, { parentConversationId: 2 })
  const nested = peer(6, { parentConversationId: 4, status: 'working' })
  h.conversations.set(6, nested)
  f.executions.push({ id: 'a', title: 'workflow', kind: 'workflow', status: 'idle', source: { conversationId: 2, requestId: 'previous', inputId: a.inputId! }, childConversationIds: [4] },
    { id: 'child', title: 'child', kind: 'subagent', status: 'running', source: { conversationId: 4, upstreamExecutionId: 'a' }, childConversationIds: [6] })
  const changed = h.changes()
  await h.dispatchEvent('plugin.session_doc.updated', { doc: { conversationId: 4, pluginId: WORKTREE_PLUGIN_ID, name: 'runs' } })
  assert.ok(h.changes() > changed)
  f.samples.length = 0
  assert.deepEqual((await h.relations()).requests?.map(r => r.activity), ['idle', 'running'])
  assert.deepEqual(f.samples, [[2], [4], [6]])
  f.samples.length = 0
  await h.invoke('relations', { conversationId: 1 })
  assert.deepEqual(f.samples, [[2, 3], [4], [6]])
  const running = h.changes()
  await h.upsert(6, { status: 'blocked', pendingAskCount: 1 })
  assert.ok(h.changes() > running)
  const blocked = await h.relations()
  assert.deepEqual(blocked.requests?.map(r => [r.activity, r.attentionConversationId]), [['idle', undefined], ['needs_attention', 6]])
  assert.equal(blocked.items.find(r => r.conversationId === 2)?.activity, 'needs_attention')
  await h.upsert(6, { status: 'error', pendingAskCount: 0 })
  assert.equal((await h.relations()).requests?.[1]?.failed, true)
  f.executions.length = 0
  assert.equal((await h.relations()).requests?.[1]?.activity, 'idle')
})

messageTest('普通进度、静默记录、确认、停止等待和不需回复的消息不触发完成提示', async ({ h }) => {
  const first = await h.send()
  await h.upsert(2, { status: 'working', runSubmissionIds: [first.submissionId!], doing: '核对依赖' })
  assert.equal((await h.relations()).items[0]?.activity, 'running')
  const ack = await h.reply(first.messageId, '进度 50%', { intent: 'ack', requestId: 'progress' })
  assert.equal(ack.delivery, 'stored')
  for (const quiet of [true, undefined] as const) {
    await h.upsert(2, { status: 'done', unread: true, runSubmissionIds: undefined, quiet })
    const { items, requests } = await h.relations()
    assert.equal(items[0]?.activity, 'idle')
    assert.equal(requests?.[0]?.latestMessageId, first.messageId)
    assert.equal(requests?.[0]?.waiting, true)
  }
  await h.invoke('stop_waiting', { messageId: first.messageId }, 1)
  const note = await h.send({ ...request, requestId: 'note', requireReply: false })
  for (const owner of [first, note]) {
    const result = await h.reply(owner.messageId)
    assert.equal(result.delivery, 'stored')
    await assertRejectsCode(() => h.read(result.messageId), 'message_conflict')
  }
  assert.equal((await h.relations()).items[0]?.unreadCount, 0)
  assert.ok((await h.query()).items.every(row => !('unread' in row)))
})

messageTest('仅收件人可读，受限调用不可换身份，跨域仅保留原关联', async ({ f, h }) => {
  const row = await h.send()
  const result = await h.reply(row.messageId)
  for (const id of [2, 3, 4]) await assertRejectsCode(() => h.read(result.messageId, id), 'conversation_scope_violation')
  const scoped = (action: string, input: object) => h.host.invokeAction(COLLABORATION_PLUGIN_ID, action, input, { conversationId: 2 },
    { surface: 'http', authKind: 'process', callerPrincipal: 'acp' })
  await assertRejectsCode(() => scoped('mark_result_read', { conversationId: 1, messageId: result.messageId }), 'validation_error')
  await assertRejectsCode(() => scoped('relations', { conversationId: 1 }), 'validation_error')
  assert.equal((await h.query({ messageId: result.messageId })).items[0]?.unread, true)
  f.members.delete(2)
  assert.deepEqual((await h.relations()).items, [])
  await assert.rejects(h.read(result.messageId))
  const cross = await h.send({ ...request, requestId: 'other' })
  const reply = await h.reply(cross.messageId)
  assert.equal(reply.delivery, 'delivered')
  assert.equal((await h.query({ messageId: reply.messageId })).items[0]?.unread, undefined)
  f.samples.length = 0
  assert.deepEqual(await h.relations(), { items: [{ conversationId: 2, restricted: true, updatedAt: cross.createdAt }], requests: [] })
  assert.deepEqual(f.samples, [])
  await assert.rejects(h.read(reply.messageId))
})

messageTest('仅凭交接查看请求的 ACP 换项目后不能再读取正文和回复标识，原始双方仍保留请求', async ({ f, h }) => {
  const root = await h.send({ ...request, text: '原项目保密内容' })
  await h.invoke('handoff', { messageId: root.messageId, expectedReplyConversationId: 1, expectedHandoffVersion: 0, targetConversationId: 3, targetScope: scope }, 1)
  const reply = await h.reply(root.messageId)
  const scoped = (input: object) => h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'messages', input, { conversationId: 3 },
    { surface: 'http', authKind: 'process', callerPrincipal: 'acp' }) as Promise<MessagePage>
  assert.equal((await scoped({ messageId: root.messageId })).items[0]?.replyMessageId, reply.messageId)
  const next = { ...f.group, id: 'other' }
  f.groups.set(next.id, next)
  f.members.set(3, next)
  for (const input of [{}, { messageId: root.messageId }, { rootMessageId: root.messageId }, { q: '保密' }]) {
    assert.deepEqual(await scoped(input), { items: [], total: 0, unavailable: [] })
  }
  assert.deepEqual((await h.relations(3)).items, [])
  for (const id of [1, 2]) {
    const original = (await h.query({ messageId: root.messageId }, id)).items[0]
    assert.equal(original?.text, '原项目保密内容')
    assert.equal(original?.sourceConversationId, 1)
    assert.equal(original?.replyMessageId, undefined)
  }
})

messageTest('排队追加尚未放入会话时原结果送达，撤回追加并重启后保留未读和定位', async ({ f, h }) => {
  const root = await h.send()
  await h.upsert(2, { status: 'working', runSubmissionIds: [root.submissionId!] })
  f.options.after = async d => {
    if (d.id === 2) f.submissions.set(`2/${d.opts.requestId}`, { id: 2, requestId: d.opts.requestId, status: 'queued' })
  }
  const more = await h.send({ intent: 'append', replyTo: root.messageId, text: '补充', requestId: 'queued' })
  assert.equal(more.delivery, 'queued')
  const answer = await h.reply(root.messageId)
  assert.equal(answer.delivery, 'delivered')
  f.options.withdraw = async () => {
    f.submissions.set(`2/${more.inputId}`, { id: 2, requestId: more.inputId!, status: 'unanswered', unplaced: true })
    return 'withdrawn'
  }
  await h.invoke('withdraw', { messageId: more.messageId }, 1)
  await h.upsert(2, { status: 'idle', runSubmissionIds: undefined })
  const resumed = await f.restart(h)
  const { items, requests } = await resumed.relations()
  assert.equal(items[0]?.unreadCount, 1)
  assert.equal(requests?.[0]?.latestMessageId, answer.messageId)
  assert.equal(requests?.[0]?.resultMessageId, answer.messageId)
  assert.equal((await resumed.query({ messageId: answer.messageId })).items[0]?.unread, true)
  await resumed.read(answer.messageId)
  assert.equal((await resumed.relations()).items[0]?.activity, 'idle')
})

messageTest('结果已受理但查询回执失败，追加送达后重启按原受理顺序恢复未读', async ({ f, h }) => {
  const root = await h.send()
  f.options.after = async () => { f.options.failLookup = true }
  const answer = await h.reply(root.messageId)
  assert.equal(answer.delivery, 'pending')
  assert.equal((await h.relations()).items[0]?.unreadCount, 0)
  f.options.after = async () => {}
  f.options.failLookup = false
  const more = await h.send({ intent: 'append', replyTo: root.messageId, text: '新要求', requestId: 'more' })
  const resumed = await f.restart(h)
  const { items, requests } = await resumed.relations()
  assert.equal(f.sent.length, 3)
  assert.equal(items[0]?.unreadCount, 1)
  assert.equal(requests?.[0]?.latestMessageId, more.messageId)
  assert.equal(requests?.[0]?.resultMessageId, answer.messageId)
  assert.equal(requests?.[0]?.waiting, true)
  assert.equal((await resumed.query({ messageId: answer.messageId })).items[0]?.unread, true)
})

messageTest('原结果尝试投递但未受理，追加后重启才真正送达的旧结果不成为未读', async ({ f, h }) => {
  const root = await h.send()
  f.options.before = async () => { throw new Error('rejected before admission') }
  const answer = await h.reply(root.messageId)
  assert.equal(answer.delivery, 'pending')
  assert.ok(answer.inputId && !f.submissions.has(`1/${answer.inputId}`))
  f.options.before = async () => {}
  const more = await h.send({ intent: 'append', replyTo: root.messageId, text: '新要求', requestId: 'more' })
  const resumed = await f.restart(h)
  const result = (await resumed.query({ messageId: answer.messageId })).items[0]
  assert.equal(result?.delivery, 'delivered')
  assert.equal(result?.unread, undefined)
  const { requests } = await resumed.relations()
  assert.equal(requests?.[0]?.latestMessageId, more.messageId)
  assert.equal(requests?.[0]?.resultMessageId, undefined)
  await assertRejectsCode(() => resumed.read(answer.messageId), 'message_conflict')
})

messageTest('排队追加已经放入会话但通知尚未处理，旧回复按真实回执判定为迟到', async ({ f, h }) => {
  const root = await h.send()
  f.options.after = async d => {
    if (d.id === 2) f.submissions.set(`2/${d.opts.requestId}`, { id: 2, requestId: d.opts.requestId, status: 'queued' })
  }
  const more = await h.send({ intent: 'append', replyTo: root.messageId, text: '补充', requestId: 'queue' })
  assert.equal(more.delivery, 'queued')
  f.submissions.set(`2/${more.inputId}`, { id: 2, requestId: more.inputId!, status: 'placed' })
  const old = await h.reply(root.messageId)
  assert.equal(old.delivery, 'delivered')
  assert.equal((await h.query({ messageId: old.messageId })).items[0]?.unread, undefined)
  const resumed = await f.restart(h)
  const { items, requests } = await resumed.relations()
  assert.equal(items[0]?.unreadCount, 0)
  assert.equal(requests?.[0]?.latestMessageId, more.messageId)
  assert.equal(requests?.[0]?.resultMessageId, undefined)
})

messageTest('追加附件失败后，原要求结果即使较晚送达并读完也保留失败及定位', async ({ h, f }) => {
  const root = await h.send()
  await assertRejectsCode(() => h.send({ intent: 'append', replyTo: root.messageId, text: '追加附件', requestId: 'missing',
    expectedScope: scope, attachments: ['missing'] }), 'not_found')
  const failed = (await h.query({ intent: 'append' })).items[0]!
  assert.equal(failed.delivery, 'failed')
  const result = await h.reply(root.messageId)
  await h.read(result.messageId)
  const resumed = await f.restart(h)
  const { items, requests } = await resumed.relations()
  assert.equal(items[0]?.failed, true)
  assert.equal(items[0]?.unreadCount, 0)
  assert.equal(requests?.[0]?.activity, 'needs_attention')
  assert.equal(requests?.[0]?.failed, true)
  assert.equal(requests?.[0]?.latestMessageId, failed.messageId)
  await resumed.send({ intent: 'append', replyTo: root.messageId, text: '重新追加', requestId: 'retry' })
  assert.equal((await resumed.relations()).items[0]?.failed, undefined)
})

messageTest('跨域交接与同域请求共用一个对端时，卡片只聚合同域请求及其未读', async ({ h, f }) => {
  f.members.delete(1)
  f.members.delete(2)
  const direct = await h.send()
  const answer = await h.reply(direct.messageId)
  const expected = await h.relations()
  assert.equal(expected.items[0]?.unreadCount, 1)
  assert.equal(expected.requests?.[0]?.resultMessageId, answer.messageId)
  const cross = await h.send({ ...request, title: '项目内消息' }, 3)
  await h.invoke('handoff', { messageId: cross.messageId, expectedReplyConversationId: 3, expectedHandoffVersion: 0, targetConversationId: 1, targetScope: null }, 3)
  const crossResult = await h.reply(cross.messageId)
  assert.deepEqual(await h.relations(), expected)
  const append = await h.send({ intent: 'append', replyTo: crossResult.messageId, requestId: 'cross-append', text: '交接后的追加' })
  const reply = await h.reply(append.messageId)
  assert.deepEqual(await h.relations(), expected)
  assert.equal((await h.query({ messageId: reply.messageId })).items[0]?.unread, undefined)
  assert.deepEqual(await h.invoke('relations', { conversationId: 1 }), { items: expected.items })
  const resumed = await f.restart(h)
  assert.deepEqual(await resumed.relations(), expected)
  await resumed.read(answer.messageId)
  assert.equal((await resumed.relations()).items[0]?.activity, 'idle')
})

messageTest('真实执行按来源和下游关联，结束未答只通知一次，不回传私有正文', async ({ f, h }) => {
  const a = await h.send()
  const b = await h.send({ ...request, requestId: 'b' })
  const run: ConversationExecution = { kind: 'workflow', id: 'parent', title: 'check', status: 'running', source: { conversationId: 2, requestId: a.inputId!, inputId: 'newer' } }
  f.executions.push({ ...run, id: 'child', source: { upstreamExecutionId: 'parent' } }, run)
  const page = (await h.query()).items
  assert.deepEqual(page.find(r => r.messageId === a.messageId)?.executions?.map(e => e.id), ['parent', 'child'])
  assert.equal(page.find(r => r.messageId === b.messageId)?.executions, undefined)
  await h.settle(2, 'unrelated')
  await h.settle(2, a.inputId!)
  assert.equal(f.sent.length, 2)
  await h.settle(2, b.inputId!)
  await h.settle(2, b.inputId!, 'failed')
  assert.equal(f.sent.length, 3)
  assert.doesNotMatch(f.sent[2]!.text, /private content/)
  assert.equal(h.coordination.needsAttention(2), true)
  assert.equal((await h.query({ intent: 'blocked' })).items[0]?.replyTo, b.messageId)
  const { items, requests } = await h.relations()
  assert.equal(items[0]?.failed, true)
  assert.equal(items[0]?.activity, 'needs_attention')
  assert.equal(items[0]?.unreadCount, 0)
  assert.deepEqual(requests?.map(r => [r.rootMessageId, r.activity]), [[b.messageId, 'needs_attention'], [a.messageId, 'running']])
  f.executions.splice(0)
  const next = await f.restart(h)
  assert.equal(f.sent.length, 4)
  assert.equal(next.coordination.replyStatus(1, a.messageId), 'completed')
  await f.restart(next)
  assert.equal(f.sent.length, 4)
})

messageTest('待审批不唤醒发起人，审批解除再传达结果，不自动转发问句', async ({ f, h }) => {
  const a = await h.send()
  await h.upsert(2, { pendingAskCount: 1, status: 'blocked' })
  await h.settle(2, a.inputId!)
  assert.equal((await h.reply(a.messageId)).delivery, 'pending')
  await f.drain()
  assert.equal(f.sent.length, 1)
  await h.upsert(2, { pendingAskCount: 0, status: 'done' })
  await f.drain()
  assert.equal(f.sent.length, 2)
  assert.equal(f.sent[1]?.opts.meta.intent, 'result')
})

messageTest('停止等待只解除回复要求，撤回只接受未进入执行的投递', async ({ f, h }) => {
  const first = await h.send()
  await assertRejectsCode(() => h.invoke('withdraw', { messageId: first.messageId }, 1), 'message_conflict')
  await h.invoke('stop_waiting', { messageId: first.messageId }, 1)
  assert.equal(h.coordination.replyStatus(1, first.messageId), 'unavailable')
  assert.equal((await h.reply(first.messageId)).delivery, 'stored')
  assert.equal(f.sent.length, 1)
  f.options.after = async d => { f.submissions.set(`2/${d.opts.requestId}`, { id: 2, requestId: d.opts.requestId, status: 'queued' }) }
  const queued = await h.send({ ...request, requestId: 'queue' })
  assert.equal(queued.delivery, 'queued')
  await assertRejectsCode(() => h.reply(queued.messageId), 'message_conflict')
  f.options.withdraw = async (id, submissionId) => {
    assert.deepEqual([id, submissionId], [2, 2])
    f.submissions.set(`2/${queued.inputId}`, { id: 2, requestId: queued.inputId!, status: 'done', unplaced: true })
    return 'withdrawn'
  }
  await h.invoke('withdraw', { messageId: queued.messageId }, 1)
  const next = await f.restart(h)
  assert.equal((await next.query({ messageId: queued.messageId })).items[0]?.delivery, 'withdrawn')
  assert.equal((await next.query({ waiting: true })).total, 0)
})

messageTest('交接接管按指定会话和版本并发核对，重启只交付当前接收人', async ({ h, f }) => {
  const { messageId } = await h.send()
  await h.upsert(1, { status: 'working' })
  const reply = await h.reply(messageId)
  const input = { messageId, expectedReplyConversationId: 1, expectedHandoffVersion: 0, targetConversationId: 3, targetScope: scope }
  const results = await Promise.allSettled([h.invoke('handoff', input, 1), h.invoke('takeover', input, 3)])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  await assertRejectsCode(() => h.invoke('handoff', input, 1), 'handoff_conflict')
  const next = await f.restart(h)
  assert.equal(next.coordination.replyStatus(1, messageId), 'unavailable')
  assert.equal(next.coordination.replyStatus(3, messageId), 'completed')
  assert.equal((await next.query({ messageId: reply.messageId }, 3)).items[0]?.targetConversationId, 3)
  assert.deepEqual(f.sent.map(d => d.id), [2, 3])
  assert.equal((await next.relations()).items[0]?.unreadCount, 0)
  assert.equal((await next.relations(3)).requests?.[0]?.resultMessageId, reply.messageId)
  assert.equal((await next.relations(3)).items[0]?.unreadCount, 1)
  assert.equal((await next.query({ messageId: reply.messageId }, 3)).items[0]?.unread, true)
  await assertRejectsCode(() => next.read(reply.messageId), 'conversation_scope_violation')
  await next.read(reply.messageId, 3)
  assert.equal((await next.relations(3)).items[0]?.unreadCount, 0)
})

messageTest('拒绝冒领、回路、子会话、新建专属参数以及权限变化，忙时明确拒绝', async ({ f, h }) => {
  const { messageId } = await h.send()
  await assertRejectsCode(() => h.reply(messageId, 'fake', {}, 3), 'conversation_scope_violation')
  await assertRejectsCode(() => h.send({ ...request, targetConversationId: 1 }, 2), 'message_cycle')
  await h.send({ ...request, targetConversationId: 3 }, 2)
  await assertRejectsCode(() => h.send({ ...request, targetConversationId: 1 }, 3), 'message_cycle')
  await assertRejectsCode(() => h.send({ ...request, targetConversationId: 4, requestId: 'child' }), 'conversation_scope_violation')
  await assertRejectsCode(() => h.send({ ...request, model: 'faux/default', requestId: 'model' }), 'validation_error')
  f.options.guard = true
  await assertRejectsCode(() => h.send({ ...request, requestId: 'guard' }), 'spawn_denied')
  f.options.guard = false
  await h.upsert(2, { status: 'working' })
  await assertRejectsCode(() => h.send({ ...request, requestId: 'busy', whenBusy: 'reject' }), 'conversation_busy')
  assert.equal(f.sent.length, 2)
})

messageTest('忙时暂存的阻塞被同一请求的新结果取代，不重复唤醒也不丢失历史', async ({ f, h }) => {
  const { messageId } = await h.send()
  await h.upsert(1, { status: 'working' })
  await h.reply(messageId, 'temporary problem', { intent: 'blocked', requestId: 'block' })
  const result = await h.reply(messageId, 'resolved')
  await h.upsert(1, { status: 'idle' })
  await f.drain()
  assert.equal(f.sent.length, 2)
  assert.equal(f.sent[1]?.opts.meta.messageId, result.messageId)
  assert.equal((await h.query({ intent: 'blocked' })).items[0]?.delivery, 'stored')
  assert.equal(h.coordination.replyStatus(1, messageId), 'completed')
})

messageTest('阻塞只提示处理，真实结果取代阻塞后需逐条确认；后续阻塞不会盖过结果', async ({ h }) => {
  const { messageId } = await h.send()
  const blocked = await h.reply(messageId, '缺少环境', { intent: 'blocked', requestId: 'block' })
  const attention = (await h.relations()).requests?.[0]
  assert.equal(attention?.activity, 'needs_attention')
  assert.equal(attention?.unread, false)
  assert.equal(attention?.failed, undefined)
  await assertRejectsCode(() => h.read(blocked.messageId), 'message_conflict')
  const result = await h.reply(messageId, '已解决')
  const late = await h.reply(messageId, '旧错误', { intent: 'blocked', requestId: 'late' })
  assert.equal(late.delivery, 'stored')
  const resolved = (await h.relations()).requests?.[0]
  assert.equal(resolved?.activity, 'unread_done')
  assert.equal(resolved?.latestMessageId, result.messageId)
  assert.equal(resolved?.resultMessageId, result.messageId)
})

messageTest('受理结果后响应丢失且原收件人已删除，接管不向另一会话重复投递', async ({ h, f }) => {
  const { messageId } = await h.send()
  f.options.after = async () => { f.options.failLookup = true; throw new Error('ambiguous') }
  assert.equal((await h.reply(messageId)).delivery, 'pending')
  await h.remove(1)
  f.options.failLookup = false
  await assertRejectsCode(() => h.invoke('takeover', {
    messageId, expectedReplyConversationId: 1, expectedHandoffVersion: 0, targetConversationId: 3, targetScope: scope,
  }, 3), 'message_conflict')
  assert.deepEqual(f.sent.map(d => d.id), [2, 1])
})

messageTest('回复发送方和目标归属在输入钩子后再次核验，移动后不泄露内容', async ({ h, f }) => {
  const { messageId } = await h.send()
  f.options.before = async () => { f.members.delete(2) }
  const reply = await h.reply(messageId)
  assert.equal(reply.delivery, 'pending')
  assert.match(reply.error!, /message_scope_changed/)
  assert.equal(f.sent.length, 1)
  const next = await f.restart(h)
  assert.equal((await next.query({ scope })).total, 0)
  assert.equal(f.sent.length, 1)
})

messageTest('项目和全局检索标题、参与方、追加、回执和证据，分页不受新增消息挤压', async ({ h }) => {
  await h.upsert(2, { title: 'Build checker' })
  const request = await h.send()
  const answer = await h.reply(request.messageId, 'build succeeded', { sourceEntryId: 10, evidence: [{ conversationId: 2, entryId: 23 }] })
  const first = await h.query({ scope, limit: 1 })
  assert.equal(first.total, 2)
  assert.equal(first.items[0]?.sourceEntryId, 10)
  await h.send({ text: 'Fix more', requestId: 'fix', intent: 'append', replyTo: answer.messageId })
  const second = await h.query({ scope, after: { createdAt: answer.createdAt, messageId: answer.messageId } })
  assert.deepEqual(second.items.map(r => r.messageId), [request.messageId])
  for (const q of ['Build checker', '#2']) assert.equal((await h.query({ range: 'global', q }, 3)).total, 3)
  for (const q of ['23', 'succeeded', 'more']) assert.equal((await h.query({ q })).total, 1)
  assert.equal((await h.query({ limit: 0 })).total, 3)
  const relations = await h.invoke('relations', { conversationId: 2 }) as RelationPage
  assert.equal(relations.items.length, 1)
  assert.equal(relations.items[0]?.source, true)
  await h.remove(2)
  assert.equal((await h.invoke('relations', { conversationId: 1 }) as RelationPage).items.length, 0)
  await h.remove(1)
  assert.equal((await h.query({ range: 'global' }, 3)).total, 0)
})
