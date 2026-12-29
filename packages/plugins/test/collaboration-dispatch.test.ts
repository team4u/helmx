import type { WorkDetail, WorkPage } from '../src/collaboration/work-contracts.js'
import assert from 'node:assert/strict'
import { test, vi, type TestContext } from 'vitest'
import {
  HelmxError, s, type ConversationSubmissionInfo, type ConversationSummary, type HelmxAgentReportOptions,
  type PluginDefinition, type ScopedNodeFs,
} from '@helmx/protocol'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, CONVERSATION_SPAWN_GUARD_CAPABILITY_ID, WORK_BINDING_CAPABILITY_ID, WORKTREE_PLUGIN_ID, type WorkBindingCapability } from '../src/contracts.js'
import { createSerialQueue } from '../src/shared-helpers.js'
import {
  COLLABORATION_CAPABILITY_ID, COLLABORATION_PLUGIN_ID, COLLABORATION_SCOPE_CAPABILITY_ID,
  type Collaboration, type CollaborationScope, type ScopeProvider, type Tracking,
} from '../src/collaboration/contracts.js'
import { registerConversationQueries, type ConversationActivity } from '../src/collaboration/activity.js'
import { registerTracking } from '../src/collaboration/tracking.js'
import { createLedger } from '../src/collaboration/work-ledger.js'
import { registerCoordination, type DispatchReceipt, type ReportOutput } from '../src/collaboration/dispatch.js'
import { WORK_EFFECT_CAPABILITY_ID, type WorkEffectProvider } from '../src/collaboration/work-effect.js'
import type { WorkSummary } from '../src/collaboration/work-contracts.js'
import { assertRejectsCode, deferred, waitFor, makeConversationSummary, MemoryKvStore, MemorySessionDocStore, openPluginHostHarness } from './helpers/plugin-test-env.js'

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
  let tracking!: ReturnType<typeof registerTracking>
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
    const revisions: string[] = []
    let coordination!: ReturnType<typeof registerCoordination>
    let ledger!: ReturnType<typeof createLedger>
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
          ledger = createLedger(ctx)
          tracking = registerTracking(ctx, () => {})
          coordination = registerCoordination({ ...ctx, host: {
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
          } }, ledger, ids => { revisions.push(...(Array.isArray(ids) ? ids : [ids])) })
          ctx.provide<Collaboration>(COLLABORATION_CAPABILITY_ID, { ...coordination, tracking: tracking.get })
          registerConversationQueries(ctx)
        },
      }],
    })
    conversations = h.conversations
    await h.host.start()
    await h.host.reconcile()
    const deleted = (conversationId: number) => h.dispatchEvent('conversation.deleted', { type: 'conversation.deleted', conversationId })
    const invoke = (action: string, input: unknown, conversationId?: number) => h.host.invokeAction(COLLABORATION_PLUGIN_ID, action, input, { conversationId })
    const detail = (workId = ledger.records.keys().next().value!) => invoke('work_detail', { range: 'global', workId }) as Promise<WorkDetail>
    return {
      ...h, coordination, detail, ledger,
      activity: (input: object) => invoke('activity', input) as Promise<ConversationActivity>,
      track: (conversationId: number, tracking: Tracking | null) => invoke('track', { conversationId, tracking }),
      takeover: (workId: string, conversationId: number, expectedOwnerConversationId: number | null, requestId = 'transfer', expectedOwnerVersion = 0) =>
        h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'work_update', {
          workId, operation: 'takeover', conversationId, expectedOwnerConversationId, expectedOwnerVersion, expectedRevision: 1, requestId,
          expectedOwnerScope: withScope && members.has(conversationId) ? { pluginId: scope.pluginId, id: members.get(conversationId)!.id } : null,
        }, {}, { surface: 'http', authKind: 'user' }) as Promise<WorkSummary>,
      work: (action: string, input: object, id = 1) => invoke(`work_${action}`,input,id) as Promise<WorkSummary>,
      query: (input: object = {}, id = 1) => invoke('work',input,id) as Promise<{items:WorkSummary[]; total:number; unavailable:string[]}>,
      accept: (workId: string, reportId: string, id = 1) => invoke('work_update', {workId, reportId, expectedOwnerVersion: ledger.records.get(workId)?.takeover?.version ?? 0, operation:'accept', requestId:'accept', expectedRevision:1},id) as Promise<WorkSummary>,
      revision: () => revisions.length, revisions,
      dispatch: (input: object = request, id = 1) => invoke('dispatch', input, id) as Promise<DispatchReceipt>,
      report: (workId: string, summary: string, extra: object = {}, id = 2) => invoke('report', { revision: 1, workId, kind: 'result', summary, ...extra }, id) as Promise<ReportOutput>,
      list: (extra: object = {}) => invoke('work', { ...(!('scope' in extra) && { range: 'global' }), includeClosed: true, orderBy: 'createdAt', ...extra }) as Promise<WorkPage>,
      deleted,
      remove(id: number) {
        h.conversations.delete(id)
        return deleted(id)
      },
      directoryChanged: () => h.dispatchEvent('plugin.doc.updated', { doc: { pluginId: scope.pluginId, name: 'directory' } }),
      upsert: (id: number, patch: Partial<ConversationSummary>) => {
        const conversation = Object.assign(conversations.get(id)!, patch)
        return h.dispatchEvent('conversation.upsert', { type: 'conversation.upsert', conversation })
      },
      settle: (id: number, meta: Record<string, unknown>) => h.host.runHook('turn_settled', {
        conversation: conversations.get(id)!, inputs: [{ id: 'in', origin: 'agent', text: 'x', meta, createdAt: 2 }],
        outcome: 'completed', assistantText: 'finished', settledAt: 3,
      }),
    }
  }
  async function restart(previous: { host: { dispose(): Promise<void> } }, withScope = true) {
    await previous.host.dispose()
    return boot(withScope)
  }
  return { boot, restart, group, groups, members, get tracking() { return tracking }, store, submissions, sent, options, kv, worktrees, drain: queue.drain }
}

type DispatchFixture = ReturnType<typeof fixture>
type DispatchHost = Awaited<ReturnType<DispatchFixture['boot']>>
const dispatchTest = test.extend<{ f: DispatchFixture; h: DispatchHost; standalone: DispatchHost }>({
  f: async ({ onTestFinished }, provide) => provide(fixture({ onTestFinished })),
  h: async ({ f }, provide) => provide(await f.boot()),
  standalone: async ({ f }, provide) => provide(await f.boot(false)),
})

dispatchTest('stale source scope refuses dispatch before creating or sending to a peer', async ({ f, h }) => {
  const input = { text: 'Delegate', requestId: 'draft' }
  for (const expectedScope of [null, { ...scope, id: 'old' }, { ...scope, pluginId: 'other' }]) {
    await assertRejectsCode(() => h.dispatch({ ...input, expectedScope }), 'dispatch_scope_changed', 409)
  }
  f.members.delete(1)
  await assertRejectsCode(() => h.dispatch({ ...input, expectedScope: scope }), 'dispatch_scope_changed', 409)
  assert.equal(h.createdConversations.length, 0)
  assert.equal((await h.list()).total, 0)
  assert.deepEqual(f.sent, [])
  await h.dispatch({ ...input, expectedScope: null })
  assert.equal(h.createdConversations.length, 1)
  assert.equal(f.sent.length, 1)
})

dispatchTest('membership changing during peer preparation leaves no creation intent or peer', async ({ f, h }) => {
  const input = { text: 'Delegate', requestId: 'draft', expectedScope: scope }
  f.options.onCanonicalRoot = () => { f.members.delete(1) }
  await assertRejectsCode(() => h.dispatch(input), 'dispatch_scope_changed', 409)
  assert.equal(h.createdConversations.length, 0)
  assert.equal((await h.list()).total, 0)
  assert.deepEqual(f.sent, [])
  f.options.onCanonicalRoot = () => {}
  f.members.set(1, f.group)
  const task = await h.dispatch(input)
  assert.deepEqual(task.scope, scope)
  assert.equal(h.createdConversations.length, 1)
})

dispatchTest('a live submission cannot claim an effect approval addressed to a different assignment', async ({ h }) => {
  const { workId } = await h.dispatch(request)
  await h.upsert(2, { status: 'working', runSubmissionId: 1, pendingAskCount: 1 })
  const ask = { id: 'effect', conversationId: 2, status: 'pending', kind: 'approval', title: 'Confirm', ownerPluginId: COLLABORATION_PLUGIN_ID }
  await h.dispatchEvent('ask.upsert', { type: 'ask.upsert', ask })
  const read = async () => (await h.query({ workId })).items[0]!
  assert.equal((await read()).ask, undefined)
  await h.dispatchEvent('ask.upsert', { type: 'ask.upsert', ask: { ...ask, id: 'native', ownerPluginId: undefined } })
  assert.deepEqual((await read()).ask, { conversationId: 2, askId: 'native' })
  assert.ok((await read()).operations.includes('stop_waiting'))
  await h.work('update', { workId, operation: 'stop_waiting', expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'stop' })
  assert.equal(h.conversations.get(2)?.runSubmissionId, 1)
  assert.equal(h.conversations.get(2)?.pendingAskCount, 1)
})

dispatchTest('dispatch links a verified source entry and cannot be replayed at another anchor', async ({ h, f }) => {
  const action = { ...request, targetConversationId: 1, sourceEntryId: 10 }
  const { workId } = await h.dispatch(action, 2)
  const task = await h.detail(workId)
  assert.deepEqual([task?.sourceEntryId, task?.sourceConversationId], [10, 2])
  await assertRejectsCode(() => h.dispatch({ ...action, sourceEntryId: 23 }, 2), 'request_id_conflict')
  assert.equal(f.sent.length, 1)
})

dispatchTest('dispatch creates one foreground peer using the scope defaults, isolates and resumes the same target', async ({ f, h }) => {
  const input = { text: 'implement', title: 'Worker', isolation: 'worktree', requestId: 'create' }
  const [first, second] = await Promise.all([h.dispatch(input), h.dispatch(input)])
  assert.deepEqual(second, first)
  const id = first.targetConversationId
  assert.deepEqual(h.createdConversations.map(({ init: { tags: _, ...init } }) => init), [{ title: 'Worker', ownedBy: 'human', profileId: 'reviewer', nodeId: 'remote', cwd: '/repo/app' }])
  assert.equal(first.worktreeId, `remote:/trees/${id}`)
  assert.equal(f.tracking.get(id), undefined)
  assert.ok(h.coordination.instruction(id)?.includes(first.workId))
  assert.equal(f.sent.length, 1)
  assert.deepEqual(f.sent[0]?.opts.meta, { renderer: 'collaboration:dispatch', scope, workId: first.workId, sourceConversationId: 1, targetConversationId: id })
  assert.equal((await h.query({ workId: first.workId })).items[0]?.title, input.title)
  await assertRejectsCode(() => h.dispatch({ ...input, title: 'Other worker' }), 'request_id_conflict', 409)
  await assertRejectsCode(() => h.dispatch({ ...input, text: 'different' }), 'request_id_conflict')
  const next = await h.dispatch({ ...request, targetConversationId: id, isolation: 'worktree' })
  assert.equal(next.worktreeId, first.worktreeId)
  assert.equal(f.worktrees.size, 1)
  const one = await h.report(first.workId, 'one', {}, id)
  await h.accept(first.workId,one.reportId)
  assert.equal(f.tracking.get(id), undefined)
  const two = await h.report(next.workId, 'two', {}, id)
  assert.equal(f.tracking.get(id), undefined)
  await h.accept(next.workId,two.reportId)
  assert.equal(f.tracking.get(id), undefined)
  assert.equal(h.coordination.instruction(id), undefined)
  assert.equal((await h.list()).total, 2)
})

dispatchTest('新建委托分别应用会话和首轮配置，以来源会话复制附件，重放校验完整草稿', async ({ f, h }) => {
  const upload = await h.backend.createArtifact!(1, { name: 'brief.txt', bytes: new TextEncoder().encode('instructions') })
  const reference = { provider: 'core:workspace', id: 'src/main.ts', label: 'main.ts', hint: 'entry point' }
  const input = {
    text: 'Review `main.ts`', requestId: 'draft', nodeId: 'remote', cwd: '/repo/explicit',
    model: 'faux/default', thinkingLevel: 'low', nextTurnModel: 'faux/first', nextTurnThinkingLevel: 'high',
    attachments: [upload.id], references: [reference],
  }
  const result = await h.dispatch(input)
  const id = result.targetConversationId
  const { tags: _, ...init } = h.createdConversations[0]!.init
  assert.deepEqual(init, {
    title: 'Review main.ts', profileId: 'reviewer', ownedBy: 'human', nodeId: 'remote', cwd: input.cwd, model: input.model,
  })
  const peer = h.conversations.get(id)!
  assert.equal(peer.thinkingLevel, 'low')
  const copy = h.createdArtifacts[1]!
  assert.equal(copy.conversationId, id)
  assert.equal(copy.text, 'instructions')
  assert.notEqual(copy.artifact.id, upload.id)
  const { opts, text } = f.sent[0]!
  assert.match(text, /^\[Dispatch from #1\]\nReview `main.ts`/)
  assert.deepEqual(opts, {
    requestId: `collaboration:dispatch:${result.workId}`, meta: { renderer: 'collaboration:dispatch', workId: result.workId, scope, sourceConversationId: 1, targetConversationId: id },
    whenPendingAsk: 'reject', whenBusy: 'followUp', expectedStateSeq: peer.stateChangeSeq,
    attachments: [copy.artifact.id], references: [reference], model: 'faux/first', thinkingLevel: 'high',
  })
  const reordered = { id: reference.id, hint: reference.hint, label: reference.label, provider: reference.provider }
  assert.deepEqual(await h.dispatch({ ...input, references: [reordered] }), result)
  for (const patch of [
    { nodeId: 'local' }, { cwd: '/other' }, { model: 'faux/other' }, { thinkingLevel: 'high' },
    { nextTurnModel: 'faux/other' }, { nextTurnThinkingLevel: 'medium' }, { attachments: ['other'] },
    { references: [{ ...reference, hint: 'changed' }] },
  ]) await assertRejectsCode(() => h.dispatch({ ...input, ...patch }), 'request_id_conflict', 409)
  assert.equal(h.createdConversations.length, 1)
  assert.equal(h.createdArtifacts.length, 2)
  assert.equal(h.updateCalls.length, 1)
  assert.equal(f.sent.length, 1)
  await h.report(result.workId, 'Done', {}, id)
  for (const key of ['model', 'thinkingLevel', 'references', 'attachments']) assert.ok(!(key in f.sent[1]!.opts))
})

dispatchTest('复用会话只命名工作，重启重试不改会话名，改标题或省略原标题均冲突', async ({ h, f }) => {
  await h.upsert(2, { title: '长期维护' })
  const input = { ...request, title: '统一会话状态', text: '核对状态来源并补充测试' }
  const result = await h.dispatch(input)
  assert.equal(h.conversations.get(2)?.title, '长期维护')
  assert.equal(h.updateCalls.length, 0)
  const resumed = await f.restart(h)
  assert.deepEqual(await resumed.dispatch(input), result)
  await assertRejectsCode(() => resumed.dispatch({ ...input, title: '核对状态' }), 'request_id_conflict', 409)
  await assertRejectsCode(() => resumed.dispatch({ ...request, text: input.text }), 'request_id_conflict', 409)
  assert.equal((await resumed.query({ workId: result.workId })).items[0]?.title, input.title)
  assert.equal(resumed.conversations.get(2)?.title, '长期维护')
  assert.equal(resumed.updateCalls.length, 0)
  assert.equal(f.sent.length, 1)
})

dispatchTest('省略标题时提取简短目标，完整要求保留在记录和投递中，重试仍按原始参数判定', async ({ h, f }) => {
  const text = `#123 请统一会话状态，核对状态来源。\n${'补充集成测试。'.repeat(20)}`
  const input = { text, requestId: 'auto' }
  const result = await h.dispatch(input)
  const title = '统一会话状态'
  assert.equal(h.createdConversations[0]?.init.title, title)
  assert.equal(h.coordination.projection()?.[0]?.title, title)
  assert.equal((await h.detail()).text, text)
  assert.ok(f.sent[0]?.text.includes(text))
  assert.deepEqual(await h.dispatch(input), result)
  await assertRejectsCode(() => h.dispatch({ ...input, title }), 'request_id_conflict', 409)
  await assertRejectsCode(() => h.dispatch({ ...input, text: `${text}新增要求` }), 'request_id_conflict', 409)
  assert.equal(f.sent.length, 1)
})

dispatchTest('复用会话的默认工作标题跳过内部编号、代码和格式标记，长句安全截短', async ({ h }) => {
  const titleFor = async (text: string) => {
    const { workId } = await h.dispatch({ ...request, text, requestId: text })
    return (await h.query({ workId })).items[0]!.title
  }
  assert.equal(await titleFor('```txt\nnotes\n```\n## Review `main.ts`. Check results.'), 'Review main.ts')
  assert.equal(await titleFor('委托 #42 · abcdef\n核对安装步骤。'), '核对安装步骤')
  assert.equal(await titleFor('a123'.repeat(8)), '委托工作')
  assert.equal(await titleFor('[Dispatch from #123]\n目标：请帮我核对安装步骤。'), '核对安装步骤')
  assert.equal(await titleFor('排查' + '𠮷'.repeat(90)), `排查${'𠮷'.repeat(21)}…`)
})

dispatchTest('已有会话拒绝任何建会话字段，工作区与显式环境互斥，附件不能替代必填文本', async ({ h, f }) => {
  for (const patch of [
    { title: 'a'.repeat(121) }, { title: 'a\nb' }, { profileId: 'assistant' }, { workspaceId: 'repo' }, { nodeId: 'remote' }, { cwd: '/repo' },
    { model: 'faux/default' }, { thinkingLevel: 'off' }, { nextTurnModel: 'faux/first' }, { nextTurnThinkingLevel: 'high' },
    { attachments: [] }, { references: [] },
  ]) await assertRejectsCode(() => h.dispatch({ ...request, ...patch }), 'validation_error', 400)
  for (const patch of [
    { nodeId: 'remote', workspaceId: 'repo' }, { cwd: '/repo', workspaceId: 'repo' }, { nodeId: 'bad node' },
    { cwd: ' ' }, { text: ' ', attachments: ['upload'] }, { references: [{ provider: 'core:workspace' }] },
    { attachments: [1] }, { nextTurnThinkingLevel: 'invalid' }, { model: 'invalid' },
  ]) await assertRejectsCode(() => h.dispatch({ text: 'review', ...patch }), 'validation_error', 400)
  await assertRejectsCode(() => h.dispatch({ attachments: ['upload'] }), 'validation_error', 400)
  assert.equal(h.createdConversations.length, 0)
  assert.equal(f.sent.length, 0)
})

dispatchTest('项目内省略目标时采用新话题缺省，允许显式指定角色和环境', async ({ h, f }) => {
  delete f.group.defaultProfileId
  delete f.group.defaultWorkspaceId
  await h.upsert(1, { profileId: 'reviewer', cwd: '/repo/transient' })
  const implicit = await h.dispatch({ text: 'new', requestId: 'implicit' })
  const explicit = await h.dispatch({ text: 'new', requestId: 'explicit', targetScope: scope })
  for (const id of [implicit.targetConversationId, explicit.targetConversationId]) {
    const peer = h.conversations.get(id)!
    assert.equal(peer.profileId, 'assistant')
    assert.equal(peer.nodeId, 'local')
    assert.notEqual(peer.cwd, '/repo/transient')
    assert.equal(f.members.get(id), f.group)
  }
  f.group.defaultWorkspaceId = 'repo'
  const draft = {
    text: 'Review the selected directory', expectedScope: scope, requestId: 'explicit-directory',
    profileId: 'reviewer', nodeId: 'remote', cwd: '/selected',
  }
  const selected = await h.dispatch(draft)
  const peer = h.conversations.get(selected.targetConversationId)!
  assert.deepEqual([peer.profileId, peer.nodeId, peer.cwd], ['reviewer', 'remote', '/selected'])
})

dispatchTest('单独指定节点或目录跳过默认工作区，保留节点、派工和 restrictToCwd 校验', async ({ f, h }) => {
  h.profiles.get('reviewer')!.cwd = '/repo/profile'
  const byNode = await h.dispatch({ text: 'one', nodeId: 'local' })
  const byCwd = await h.dispatch({ text: 'two', cwd: '/repo/sub' })
  const a = h.conversations.get(byNode.targetConversationId)!, b = h.conversations.get(byCwd.targetConversationId)!
  assert.deepEqual([a.nodeId, a.cwd, b.nodeId, b.cwd], ['local', '/repo/profile', 'remote', '/repo/sub'])
  await assertRejectsCode(() => h.dispatch({ text: 'remote', nodeId: 'offline', cwd: '/repo' }), 'node_offline', 409)
  h.profiles.get('assistant')!.restrictToCwd = true
  await assertRejectsCode(() => h.dispatch({ text: 'escape', cwd: '/repo-other' }), 'path_outside_workspace', 403)
  await assertRejectsCode(() => h.dispatch({ text: 'cross', nodeId: 'local', cwd: '/repo' }), 'path_outside_workspace', 403)
  f.options.guard = true
  await assertRejectsCode(() => h.dispatch({ text: 'guard', cwd: '/repo' }), 'spawn_denied', 409)
  assert.equal(h.createdConversations.length, 2)
})

dispatchTest('复制附件后复核来源归属，失败重启后验证预留会话并复用已复制的附件', async ({ f, h }) => {
  const upload = await h.backend.createArtifact!(1, { name: 'brief.txt', bytes: new Uint8Array([42]) })
  const input = {
    text: 'Draft', requestId: 'copy', expectedScope: scope, cwd: '/repo/sub', model: 'faux/worker', thinkingLevel: 'medium',
    nextTurnThinkingLevel: 'high', attachments: [upload.id], isolation: 'worktree',
  }
  h.hooks.createArtifact = async conversationId => {
    f.members.delete(1)
    return { ...upload, conversationId, id: 'target-upload' }
  }
  await assertRejectsCode(() => h.dispatch(input), 'dispatch_scope_changed', 409)
  assert.equal(f.sent.length, 0)
  const failed = await h.detail()
  assert.equal(failed.admission, 'failed')
  assert.ok(!('attachmentIds' in failed))
  f.members.set(1, f.group)
  const resumed = await f.restart(h)
  const id = failed.targetConversationId
  await resumed.upsert(id, { model: 'faux/other' })
  await assertRejectsCode(() => resumed.dispatch(input), 'dispatch_target_changed', 409)
  await resumed.upsert(id, { model: input.model, thinkingLevel: 'low' })
  await assertRejectsCode(() => resumed.dispatch(input), 'dispatch_target_changed', 409)
  await resumed.upsert(id, { thinkingLevel: input.thinkingLevel })
  const retry = await resumed.dispatch(input)
  assert.equal(retry.targetConversationId, id)
  assert.equal(retry.worktreeId, failed.worktreeId)
  assert.equal(resumed.createdConversations.length, 0)
  assert.equal(resumed.updateCalls.length, 0)
  assert.equal(f.sent.length, 1)
  assert.deepEqual(f.sent[0]!.opts.attachments, ['target-upload'])
  assert.equal(f.sent[0]!.opts.thinkingLevel, 'high')
  assert.equal(f.sent[0]!.opts.model, undefined)
})

dispatchTest('only top-level peers can delegate or report, and the dispatch guard, node, ask, busy and directory checks precede admission', async ({ f, h }) => {
  await assertRejectsCode(() => h.dispatch(request, 4), 'conversation_scope_violation')
  await assertRejectsCode(() => h.dispatch({ ...request, sourceConversationId: 4 }), 'conversation_scope_violation')
  await assertRejectsCode(() => h.dispatch({ ...request, targetConversationId: 4 }), 'conversation_scope_violation')
  await assertRejectsCode(() => h.dispatch({ ...request, targetConversationId: 1 }), 'validation_error')
  f.options.guard = true
  await assertRejectsCode(() => h.dispatch(), 'spawn_denied')
  f.options.guard = false
  await h.upsert(2, { pendingAskCount: 1 })
  await assertRejectsCode(() => h.dispatch(), 'ask_pending')
  await h.upsert(2, { pendingAskCount: 0, status: 'working' })
  await assertRejectsCode(() => h.dispatch({ ...request, whenBusy: 'reject' }), 'conversation_busy')
  await h.upsert(2, { status: 'idle', nodeId: 'offline' })
  await assertRejectsCode(() => h.dispatch(), 'node_offline')
  await h.upsert(2, { nodeId: 'remote' })
  f.options.missingPath = true
  await assertRejectsCode(() => h.dispatch(), 'not_a_directory')
  f.options.missingPath = false
  h.profiles.get('assistant')!.restrictToCwd = true
  await assertRejectsCode(() => h.dispatch({ ...request, isolation: 'worktree' }), 'path_outside_workspace')
  await h.upsert(2, { cwd: '/repo-other' })
  await assertRejectsCode(() => h.dispatch(), 'path_outside_workspace')
  assert.equal(f.sent.length, 0)
  await h.upsert(3, { profileId: 'reviewer' })
  await assertRejectsCode(() => h.dispatch({ ...request, sourceConversationId: 3 }), 'path_outside_workspace')
  await h.upsert(2, { cwd: '/repo/sub' })
  const { workId } = await h.dispatch({ ...request, whenBusy: 'steer' })
  assert.equal(f.sent[0]?.opts.whenBusy, 'steer')
  await assertRejectsCode(() => h.report(workId, 'x', {}, 3), 'conversation_scope_violation')
  assert.ok(h.coordination.pending(2))
  const receipt = await h.report(workId, 'x', { conversationId: 2 }, 3)
  assert.equal(receipt.targetConversationId, 2)
  assert.equal(receipt.reportedByConversationId, 3)
  assert.match(f.sent.at(-1)!.text, /from #3 on behalf of #2/)
})

dispatchTest('reports are durable before delivery and follow an explicit takeover across deletion and reboot, with no reply loop', async ({ f, h }) => {
  const { workId } = await h.dispatch()
  const blocked = { kind: 'blocked', entryId: 10, requestId: 'wait' }
  let persisted = false
  f.options.before = async () => { persisted = f.kv.list(COLLABORATION_PLUGIN_ID, 'work-reports', {}).items.length === 1 }
  const a = await h.report(workId, 'need input', blocked)
  assert.ok(persisted)
  assert.deepEqual(await h.report(workId, 'need input', blocked), a)
  assert.equal(h.coordination.latest(2, scope)?.kind, 'blocked')
  assert.ok(h.coordination.pending(2))
  await h.settle(2, f.sent[0]!.opts.meta)
  await h.settle(1, f.sent[1]!.opts.meta)
  assert.equal(f.sent.length, 2)
  f.members.delete(1)
  await h.remove(1)
  const b = await h.report(workId, 'another blocker', { kind: 'blocked' })
  assert.equal(b.delivery, 'pending')
  assert.equal((await h.detail()).reports.length, 2)
  await h.host.dispose()
  const resumed = await f.boot()
  assert.ok(resumed.coordination.pending(2))
  assert.equal((await resumed.query({}, 2)).items[0]?.next, 'user')
  assert.equal((await resumed.takeover(workId, 3, null)).ownerConversationId, 3)
  assert.equal(f.sent.length, 3)
  await resumed.upsert(3, { pendingAskCount: 1 })
  const c = await resumed.report(workId, 'ready', { entryId: 23 })
  assert.equal(c.delivery, 'pending')
  assert.equal(resumed.coordination.pending(2), true)
  assert.equal(f.sent.length, 3)
  await resumed.upsert(3, { pendingAskCount: 0 })
  assert.equal(f.sent.length, 4)
  assert.equal(resumed.coordination.pending(2), true)
  await resumed.accept(workId,c.reportId,3)
  assert.equal(resumed.coordination.pending(2), false)
  assert.deepEqual(f.sent.at(-1)?.opts.meta, {
    renderer: 'collaboration:report', scope, workId, sourceConversationId: 1, targetConversationId: 2,
    reportId: c.reportId, kind: 'result', entryId: 23, recipientConversationId: 3,
  })
  assert.equal((await resumed.detail()).reports.length, 3)
  assert.deepEqual((await resumed.detail()).reports.map(r => r.recipientConversationId), [1, 3, 3])
  await f.restart(resumed)
  assert.equal(f.sent.length, 4)
})

dispatchTest('direct requests return to their source. Ordinary turns, queued work and incoming reports create no reports', async ({ f, h }) => {
  await h.settle(2, {})
  assert.equal(f.sent.length, 0)
  const { workId } = await h.dispatch(request, 3)
  const meta = f.sent[0]!.opts.meta
  await h.settle(2, { ...meta, renderer: 'collaboration:report' })
  await h.settle(2, {})
  const key = `2/${f.sent[0]!.opts.requestId}`
  const submission = f.submissions.get(key)!
  f.submissions.set(key, { ...submission, status: 'queued' })
  await h.upsert(2, { pendingAskCount: 1, pendingAskSince: 18 })
  assert.equal(f.sent.length, 1)
  f.submissions.set(key, submission)
  await h.upsert(2, { pendingAskCount: 1 })
  await h.upsert(2, { pendingAskCount: 1 })
  assert.equal(f.sent.length, 2)
  assert.equal(f.sent[1]?.id, 3)
  assert.equal(h.coordination.latest(2, scope)?.kind, 'blocked')
  await h.upsert(2, { pendingAskCount: 0 })
  assert.equal(h.coordination.needsAttention(2), false)
  const fixed = await h.report(workId, 'fixed')
  await h.accept(workId,fixed.reportId,3)
  assert.equal(f.sent.length, 3)
  assert.equal(f.sent.at(-1)?.id, 3)
  assert.equal(h.coordination.pending(2), false)
  await h.settle(2, meta)
  await h.settle(3, f.sent.at(-1)!.opts.meta)
  assert.equal(f.sent.length, 3)
  await h.remove(3)
  assert.equal((await h.list()).total, 0)
})

dispatchTest('a settled turn is not a final result. An owner receiving its own explicit result just retains the report', async ({ f, h }) => {
  const { workId } = await h.dispatch()
  await h.takeover(workId, 2, 1)
  const meta = f.sent[0]!.opts.meta
  await h.settle(3, meta)
  await h.settle(2, { ...meta, workId: 'missing' })
  assert.equal(h.coordination.latest(2, scope), undefined)
  await h.settle(2, meta)
  assert.equal(h.coordination.latest(2, scope), undefined)
  assert.ok(h.coordination.pending(2))
  await h.report(workId, 'finished')
  assert.equal(f.sent.length, 1)
  const task = await h.detail(workId)
  assert.equal(task.phase, 'review')
  assert.equal(task.reports.length, 1)
  assert.equal(task.reports[0]?.delivery, 'stored')
  assert.equal(task.reports[0]?.summary, 'finished')
})

dispatchTest('retry after lost admission invalidates the exact dispatch once, and completion remains distinct from a result', async ({ f, h }) => {
  f.members.clear()
  f.options.after = async () => { f.options.failLookup = true; throw new Error('lost response') }
  await assert.rejects(h.dispatch(), /lookup failed/)
  f.options.failLookup = false
  const before = h.revision()
  const { workId } = await h.dispatch()
  const task = await h.detail(workId)
  assert.equal(task?.submissionId, 1)
  assert.equal(task?.independent, true)
  assert.deepEqual(h.revisions.slice(before), [workId])
  await h.dispatch()
  assert.deepEqual(h.revisions.slice(before), [workId])
  assert.equal(f.sent.length, 1)
  const { requestId, meta } = f.sent[0]!.opts
  await h.host.runHook('turn_settled', {
    conversation: { ...h.conversations.get(2)!, completionSeq: 11, unread: true }, outcome: 'completed', settledAt: 9,
    inputs: [{ id: requestId, origin: 'agent', text: request.text, meta, createdAt: 1 }],
  })
  const completed = await h.detail(workId)
  assert.equal(completed.turnEnded, true)
  assert.equal((await h.query({ workId })).items[0]?.completionSeq, 11)
  await h.host.runHook('turn_settled', {
    conversation: { ...h.conversations.get(2)!, completionSeq: 12, unread: true }, quiet: true, outcome: 'completed', settledAt: 10, inputs: [],
  })
  assert.equal((await h.query({ workId })).items[0]?.completionSeq, 12)
  assert.equal(completed.phase, 'active')
  assert.equal(completed.reports.length, 0)
})

dispatchTest('ambiguous dispatch and report admissions are reconciled against the original submission after a restart', async ({ f, h }) => {
  f.options.after = async () => { f.options.failLookup = true; throw new Error('lost response') }
  await assert.rejects(h.dispatch(), /lookup failed/)
  assert.equal((await h.detail()).admission, 'sending')
  f.options.failLookup = false
  const resumed = await f.restart(h)
  const { workId } = await resumed.dispatch()
  assert.equal(f.sent.length, 1)
  assert.equal(resumed.coordination.pending(2), true)
  const receipt = await resumed.report(workId, 'ready')
  assert.equal(receipt.delivery, 'pending')
  assert.equal(receipt.recipientConversationId, undefined)
  assert.equal((await resumed.detail()).reports[0]!.recipientConversationId, undefined)
  await assertRejectsCode(() => resumed.takeover(workId, 3, 1), 'work_conflict')
  f.options.failLookup = false
  const again = await f.restart(resumed)
  assert.equal(f.sent.length, 2)
  const result = await again.report(workId, 'ready')
  assert.equal(result.delivery, 'delivered')
  assert.equal(result.recipientConversationId, 1)
  assert.equal(f.sent.length, 2)
})

dispatchTest('uncommitted tasks require explicit retry and use the reserved target. Accepted results survive worker deletion until the last reviewer is deleted', async ({ f, h }) => {
  const input = { text: 'create', requestId: 'new' }
  f.options.before = async () => { throw new HelmxError('conversation_state_conflict', 'state changed', 409) }
  await assertRejectsCode(() => h.dispatch(input), 'conversation_state_conflict')
  const failed = await h.detail()
  assert.equal(failed.admission, 'failed')
  await h.host.dispose()
  f.options.before = async () => {}
  const resumed = await f.boot()
  assert.equal(f.sent.length, 0)
  const retry = await resumed.dispatch(input)
  assert.equal(retry.targetConversationId, failed.targetConversationId)
  assert.equal(resumed.createdConversations.length, 0)
  await resumed.report(retry.workId, 'done', {}, retry.targetConversationId)
  const other = await resumed.dispatch()
  await resumed.report(other.workId, 'first', { kind: 'blocked' })
  await resumed.report(other.workId, 'second')
  resumed.conversations.delete(retry.targetConversationId)
  const again = await f.restart(resumed)
  assert.equal((await again.list()).total, 2)
  await again.deleted(2)
  assert.equal((await again.list()).total, 2)
  await again.remove(2)
  for (const item of (await again.query()).items) {
    assert.equal(item.phase, 'review')
    assert.equal((await again.accept(item.workId, item.reportId!)).phase, 'completed')
  }
  const history = await f.restart(again)
  assert.equal((await history.query({ phase: 'completed' })).total, 2)
  await history.remove(1)
  assert.equal((await history.list()).total, 0)
  for (const ns of ['work', 'work-reports']) assert.equal(f.kv.list(COLLABORATION_PLUGIN_ID, ns, {}).items.length, 0)
})

dispatchTest('service tracks in-flight directory change redelivery until admission', async ({ f, h }) => {
  const { workId } = await h.dispatch()
  await h.upsert(1, { status: 'working' })
  await h.report(workId, 'ready')
  h.conversations.get(1)!.status = 'idle'
  const admitted = deferred<void>(), release = deferred<void>()
  f.options.before = async () => { admitted.resolve(); await release.promise }
  await f.store.exclusive(() => h.directoryChanged())
  await admitted.promise
  try { await assertRejectsCode(() => h.host.disable(COLLABORATION_PLUGIN_ID, { force: true }), 'plugin_has_live_tasks') }
  finally { release.resolve(); await f.drain() }
  assert.equal(f.sent.at(-1)?.id, 1)
  assert.equal((await h.detail()).reports[0]?.delivery, 'delivered')
})

dispatchTest('creation receipt lost before attach is repaired on restart without creating another conversation or submitting automatically', async ({ f, h }) => {
  const input = { requestId: 'create', text: 'long job' }
  h.hooks.createConversation = async init => {
    h.conversations.set(7, peer(7, { tags: init.tags, profileId: init.profileId, cwd: init.cwd, ownedBy: 'human' }))
    throw new Error('creation response lost')
  }
  await assert.rejects(h.dispatch(input), /creation response lost/)
  assert.equal(f.members.has(7), false)
  const resumed = await f.restart(h)
  assert.equal(f.members.get(7)?.id, scope.id)
  assert.equal(f.sent.length, 0)
  assert.equal((await resumed.dispatch(input)).targetConversationId, 7)
  assert.equal(resumed.createdConversations.length, 0)
  assert.equal(f.sent.length, 1)
})

dispatchTest('an interrupted dispatch is reported once across duplicate settlement and startup, then accepts an explicit result', async ({ f, h }) => {
  const { workId } = await h.dispatch()
  const key = `2/${f.sent[0]!.opts.requestId}`
  f.submissions.set(key, { ...f.submissions.get(key)!, status: 'unanswered' })
  const resumed = await f.restart(h)
  assert.equal(f.sent.length, 2)
  assert.equal(f.sent[1]?.opts.meta.kind, 'blocked')
  const settlement = { conversation: resumed.conversations.get(2)!, inputs: [{ id: f.sent[0]!.opts.requestId, origin: 'agent' as const, text: 'x', meta: f.sent[0]!.opts.meta, createdAt: 2 }],
    outcome: 'failed' as const, error: 'interrupted', settledAt: 3 }
  await resumed.host.runHook('turn_settled', settlement)
  await resumed.upsert(2, { status: 'error' })
  assert.equal(f.sent.length, 2)
  assert.ok(resumed.coordination.instruction(2)?.includes(workId))
  const completed = await resumed.report(workId, 'complete')
  await resumed.accept(workId,completed.reportId)
  assert.equal(f.sent.length, 3)
  assert.equal(resumed.coordination.pending(2), false)
})

dispatchTest('derived tools project only timeline metadata and do not leak text or re-dispatch on a replayed call', async ({ f, h }) => {
  const tools = h.host.listTools(h.conversations.get(1))
  const dispatch = tools.find(tool => tool.name === 'collaboration_dispatch')!
  const report = tools.find(tool => tool.name === 'collaboration_report')!
  assert.ok(dispatch && report)
  assert.ok(!h.host.listTools(h.conversations.get(4)).some(tool => tool.name === dispatch.name || tool.name === report.name))
  const fields = dispatch.inputSchema.properties as Record<string, { description?: string }>
  assert.match(fields.title?.description ?? '', /work title.*existing conversation/i)
  assert.match(dispatch.promptGuidelines?.join(' ') ?? '', /title.*Unify conversation status.*targetConversationId/)
  const input = { targetConversationId: 2, title: 'Check settings', text: 'private work', whenBusy: 'reject' }
  const act = () => h.host.executeTool(dispatch.name, input, { conversationId: 1, callId: 'a' }) as Promise<DispatchReceipt>
  const output = await act()
  assert.deepEqual(await act(), output)
  assert.equal(f.sent[0]?.opts.whenBusy, 'reject')
  assert.deepEqual(dispatch.projectPresentationMeta?.(input, output), f.sent[0]?.opts.meta)
  const reply = { revision: 1, workId: output.workId, kind: 'result', summary: 'private result' }
  const receipt = await h.host.executeTool(report.name, reply, { conversationId: 2, callId: 'b' })
  assert.deepEqual(report.projectPresentationMeta?.(reply, receipt), { ...f.sent[1]?.opts.meta, delivery: 'delivered' })
  assert.equal(f.sent.length, 2)
})

dispatchTest('保留未投递成果直至负责人空闲，跳过已失效阻塞，重启后不要求原目标仍在', async ({ f, h }) => {
  const { workId } = await h.dispatch()
  await h.upsert(1, { status: 'working' })
  await h.report(workId, 'wait', { kind: 'blocked' })
  await h.report(workId, 'done')
  assert.ok(h.coordination.pending(2))
  f.members.delete(2)
  await h.remove(2)
  await assertRejectsCode(() => h.dispatch(), 'dispatch_closed', 409)
  assert.ok(h.coordination.pending(1))
  await h.host.dispose()
  h.conversations.get(1)!.status = 'idle'
  const resumed = await f.boot()
  assert.deepEqual(f.sent.map(d => d.id), [2, 1])
  assert.match(f.sent[1]!.text, /done/)
  const item = (await resumed.query()).items[0]!
  assert.equal(item.phase, 'review')
  await resumed.accept(workId, item.reportId!)
  assert.equal(resumed.coordination.pending(1), false)
  assert.equal(resumed.coordination.pending(2), false)
})

dispatchTest('重试时拒绝更换过角色或目录的目标，首次投递失败不会创建跟进', async ({ f, h }) => {
  f.options.before = async () => { throw new HelmxError('node_offline', 'Node went offline', 409) }
  const input = { text: 'New', requestId: 'never-accepted' }
  await assertRejectsCode(() => h.dispatch(input), 'node_offline')
  const target = (await h.detail()).targetConversationId
  assert.equal(f.tracking.get(target), undefined)
  assert.equal(h.coordination.needsAttention(target), true)
  f.options.before = async () => {}
  await h.upsert(target, { cwd: '/other' })
  await assertRejectsCode(() => h.dispatch(input), 'dispatch_target_changed')
  assert.equal(f.sent.length, 0)
})

dispatchTest('一条委托完成不隐藏其他阻塞，用户可以关闭未完成请求并保留手动跟进', async ({ f, h }) => {
  await h.track(2, 'open')
  const first = await h.dispatch(), second = await h.dispatch({ ...request, requestId: 'also', text: 'two' })
  await h.report(first.workId, 'Need help', { kind: 'blocked' })
  const done = await h.report(second.workId, 'Done')
  await h.accept(second.workId,done.reportId)
  assert.equal(h.coordination.latest(2, scope)?.summary, 'Need help')
  assert.equal(h.coordination.needsAttention(2, scope), false)
  assert.equal(h.coordination.projection()?.find(w => w.workId === first.workId)?.summary, 'Need help')
  const close = (conversationId: number, expectedRevision = 1) => h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'work_update', { operation: 'stop_waiting', requestId: 'stop-waiting', workId:first.workId, expectedRevision, expectedOwnerVersion: 0 },{conversationId})
  await assertRejectsCode(() => close(3),'conversation_scope_violation')
  await assertRejectsCode(() => close(1,2),'work_revision_conflict')
  await close(1)
  assert.equal(h.coordination.pending(2), false)
  assert.equal(f.tracking.get(2), 'open')
  assert.equal(h.coordination.needsAttention(2), false)
  await assertRejectsCode(() => h.dispatch(), 'dispatch_closed')
})

dispatchTest('首次确认前输入已撤回，直接返回与响应丢失都和重试一样明确拒绝', async ({ f, h }) => {
  for (const lost of [false, true]) {
    f.options.after = async ({ id, opts }) => {
      const key = `${id}/${opts.requestId}`
      f.submissions.set(key, { ...f.submissions.get(key)!, status: 'unanswered', unplaced: true })
      if (lost) throw new Error('response lost')
    }
    const dispatch = () => h.dispatch({ ...request, requestId: `withdrawn-${lost}` })
    await assertRejectsCode(dispatch, 'dispatch_closed', 409)
    await assertRejectsCode(dispatch, 'dispatch_closed', 409)
    assert.equal(h.coordination.pending(2), false)
  }
  assert.equal(f.sent.length, 2)
})

dispatchTest('用户撤回排队输入后解除占用；忙碌负责会话的回报保留在发件箱中直至可送达', async ({ f, h }) => {
  f.options.after = async d => {
    const key = `${d.id}/${d.opts.requestId}`
    f.submissions.set(key, { ...f.submissions.get(key)!, status: 'queued' })
  }
  await h.dispatch()
  const key = `2/${f.sent[0]!.opts.requestId}`
  f.submissions.set(key, { ...f.submissions.get(key)!, status: 'unanswered', unplaced: true })
  await h.upsert(2, { status: 'idle' })
  assert.equal((await h.detail()).phase, 'cancelled')
  assert.equal(h.coordination.pending(2), false)
  assert.equal(f.tracking.get(2), undefined)
  f.options.after = async () => {}
  const next = await h.dispatch({ ...request, requestId: 'second' })
  await h.upsert(1, { status: 'working' })
  assert.equal((await h.report(next.workId, 'Done')).delivery, 'pending')
  assert.equal(f.sent.length, 2)
  await h.takeover(next.workId, 3, 1)
  await h.upsert(3, { status: 'idle' })
  assert.equal(f.sent.at(-1)?.id, 3)
  assert.equal(f.sent.at(-1)?.opts.whenBusy, 'reject')
})

dispatchTest('显式跨范围委托仅投递文本和必要身份，回原会话，范围和会话过滤严格相交', async ({ f, h }) => {
  otherProject(f)
  const direct = await h.dispatch({ ...request, targetConversationId: 5 })
  const scoped = await h.dispatch({ ...request, requestId: 'same' })
  assert.equal(direct.scope, undefined)
  assert.deepEqual(scoped.scope, scope)
  assert.deepEqual(f.sent[0]!.opts.meta, {
    renderer: 'collaboration:dispatch', workId: direct.workId, sourceConversationId: 1, targetConversationId: 5,
  })
  assert.equal(f.members.get(5)?.id, 'other')
  assert.equal(h.createdConversations.length, 0)
  const result = await h.report(direct.workId, 'ready', {}, 5)
  assert.equal(result.scope, undefined)
  assert.equal(result.recipientConversationId, 1)
  assert.equal(f.sent.at(-1)?.id, 1)
  assert.equal(h.coordination.latest(5, scope), undefined)
  assert.equal(h.coordination.latest(5)?.summary, 'ready')
  assert.equal((await h.list({ sourceConversationId: 1 })).total, 2)
  const cross = (await h.list({ targetConversationId: 5 })).items[0]!
  assert.deepEqual(cross.sourceScope, scope)
  assert.deepEqual(cross.targetScope, targetScope)
  assert.equal((await h.detail(cross.workId)).independent, undefined)
  assert.equal((await h.list({ scope })).total, 2)
  for (const filter of [{ scope: targetScope }, { scope, targetConversationId: 5 }, { scope, workId: direct.workId }]) {
    assert.deepEqual((await h.list(filter)).items, [cross])
  }
  for (const filter of [{ scope: targetScope, targetConversationId: 2 }, { sourceConversationId: 3 }]) {
    assert.deepEqual(await h.list(filter), { total: 0, items: [], unavailable: [] })
  }
  const verified = await h.report(scoped.workId, 'verified')
  await h.accept(scoped.workId, verified.reportId)
  assert.equal(h.coordination.pending(2), false)
  f.members.clear()
  f.store.get = () => undefined
  const again = await f.restart(h)
  const historical = await again.list({ scope })
  assert.equal(historical.total, 2)
  assert.equal(historical.unavailable.length, 2)
  assert.ok(historical.items.every(item => !item.operations.length))
  await assertRejectsCode(() => again.query({ scope }), 'work_scope_unavailable')
  assert.equal((await again.list()).total, 2)
  assert.equal(f.tracking.get(2), undefined)
  assert.equal(again.coordination.latest(2)?.summary, 'verified')
})

dispatchTest('最近回报按最终回报时间和委托 ID 分页，同一会话的各次委托独立保留真实投递状态', async ({ f, h, onTestFinished }) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100)
  onTestFinished(() => { clock.mockRestore() })
  const first = await h.dispatch()
  await h.report(first.workId, 'earlier issue', { kind: 'blocked' })
  clock.mockReturnValue(200)
  const second = await h.dispatch({ ...request, requestId: 'second' })
  const third = await h.dispatch({ ...request, requestId: 'third' })
  const waiting = await h.dispatch({ ...request, requestId: 'waiting' })
  await h.report(waiting.workId, 'still waiting', { kind: 'blocked' })
  await h.dispatch({ ...request, requestId: 'no report' })
  const tied = [second.workId, third.workId].sort()
  clock.mockReturnValue(300)
  await h.report(tied[1]!, 'sent')
  await h.takeover(tied[0]!, 2, 1)
  await h.report(tied[0]!, 'saved')
  clock.mockReturnValue(400)
  await h.upsert(1, { status: 'working' })
  await h.report(first.workId, 'final', { entryId: 23 })
  const query = { scope, orderBy: 'resultAt', limit: 2 }
  const page = await h.list(query)
  assert.equal(page.total, 3)
  assert.deepEqual(page.items.map(d => d.workId), [first.workId, tied[0]])
  assert.deepEqual(page.items.map(r => [r.summary, r.reportAt, r.delivery]), [
    ['final', 400, 'pending'], ['saved', 300, 'stored'],
  ])
  const last = await h.list({ ...query, offset: 2 })
  assert.deepEqual(await h.list({ ...query, afterResult: { createdAt: 300, workId: tied[0] } }), { ...last, total: 1 })
  assert.deepEqual(last.items.map(d => d.workId), [tied[1]])
  assert.equal(last.items[0]?.recipientConversationId, 1)
  assert.equal(last.items[0]?.delivery, 'delivered')
  const history = await h.list({ scope })
  assert.equal(history.total, 5)
  assert.deepEqual((await h.detail(first.workId)).reports.map(r => r.kind), ['blocked', 'result'])
  await assertRejectsCode(() => h.list({ orderBy: 'invalid' }), 'validation_error')
})

dispatchTest('最近回报先核验原范围和当前目标，再计数分页，不能用委托 ID 绕过归属校验', async ({ f, h }) => {
  const kept = await h.dispatch()
  const moved = await h.dispatch({ ...request, requestId: 'moved', targetConversationId: 3 })
  const direct = await h.dispatch({ ...request, requestId: 'direct', targetConversationId: 5 })
  await h.report(kept.workId, 'kept')
  await h.report(moved.workId, 'blocker', { kind: 'blocked' }, 3)
  await h.report(moved.workId, 'private', {}, 3)
  await h.report(direct.workId, 'cross-scope', {}, 5)
  f.members.set(3, { id: 'other', workspaces: [] })
  const query = { scope, orderBy: 'resultAt', limit: 1 }
  const page = await h.list(query)
  assert.equal(page.total, 2)
  assert.deepEqual((await h.list({ ...query, limit: 3 })).items.map(d => d.workId).sort(), [kept.workId, direct.workId].sort())
  for (const filter of [{ workId: moved.workId }, { targetConversationId: 3 }, { sourceConversationId: 3 }]) {
    assert.deepEqual(await h.list({ ...query, ...filter }), { total: 0, items: [], unavailable: [] })
  }
  assert.equal((await h.list({ orderBy: 'resultAt', workId: moved.workId })).total, 0)
  assert.equal((await h.list({ orderBy: 'resultAt', workId: direct.workId })).total, 1)
  const historical = await h.list({ scope })
  assert.equal(historical.total, 3)
  assert.deepEqual(historical.unavailable, [moved.workId])
  const detail = await h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'work_detail', { scope, workId: moved.workId }) as WorkDetail
  assert.deepEqual(detail.operations, [])
  assert.deepEqual(detail.unavailable, [moved.workId])
  assert.equal(detail.reports.length, 2)
  await assertRejectsCode(() => h.list({ scope: { ...scope, pluginId: 'other' } }), 'work_scope_unavailable')
  await h.host.disable(scope.pluginId)
  await assertRejectsCode(() => h.list(query), 'work_scope_unavailable')
})

dispatchTest('无范围提供者时可以新建和复用会话，拒绝无效工作区、伪造范围和钩子重入', async ({ f, standalone: h }) => {
  await assertRejectsCode(() => h.dispatch({ ...request, scope }), 'validation_error')
  await assertRejectsCode(() => h.dispatch({ text: 'new', workspaceId: 'repo' }), 'validation_error')
  f.options.before = async () => { await assertRejectsCode(() => h.dispatch(), 'dispatch_write_reentrant') }
  const [first, again] = await Promise.all([h.dispatch(), h.dispatch()])
  assert.deepEqual(again, first)
  assert.equal(first.scope, undefined)
  assert.equal(f.sent.length, 1)
  assert.equal((await h.report(first.workId, 'done')).recipientConversationId, 1)
  const task = await h.dispatch({ text: 'new' })
  assert.equal(task.scope, undefined)
  assert.equal(f.members.has(task.targetConversationId), false)
  assert.equal(h.createdConversations[0]?.init.profileId, 'assistant')
  assert.equal(h.createdConversations[0]?.init.cwd, '/repo')
  await assertRejectsCode(() => h.list({ scope }), 'work_scope_unavailable')
  assert.equal(f.tracking.get(task.targetConversationId), undefined)
})

for (const moved of [1, 2]) dispatchTest(`无目录派工后 #${moved} 出现项目归属，无法核实期间冻结，核实迁入后关闭`, async ({ f, standalone: h }) => {
  f.members.clear()
  const { workId } = await h.dispatch()
  await h.host.dispose()
  h.conversations.get(moved)!.hasGroupMembership = true
  const hidden = await f.boot(false)
  const blocked = await hidden.detail(workId)
  assert.equal(blocked.phase, 'blocked')
  assert.deepEqual(blocked.operations, [])
  await hidden.host.dispose()
  f.members.set(moved, f.group)
  const restored = await f.boot()
  assert.equal((await restored.detail(workId)).phase, 'cancelled')
  await assertRejectsCode(() => restored.work('update', {
    workId, operation: 'amend', text: 'change', requestId: 'amend', expectedRevision: 1, expectedOwnerVersion: 0,
  }), 'work_conflict')
  await assertRejectsCode(() => restored.report(workId, 'late'), 'dispatch_not_pending')
  assert.equal(f.sent.length, 1)
})

dispatchTest('提供者停用期间项目回报等待，直接委托独立运行，复启与重复通知仅送达一次', async ({ f, h }) => {
  const scoped = await h.dispatch()
  await h.host.disable(scope.pluginId)
  assert.deepEqual(await h.dispatch(), { ...scoped, next: 'user' })
  const report = await h.report(scoped.workId, 'ready')
  assert.equal(report.delivery, 'pending')
  assert.equal(report.recipientConversationId, undefined)
  const direct = await h.dispatch({ ...request, requestId: 'direct' })
  assert.equal(direct.scope, undefined)
  assert.equal((await h.report(direct.workId, 'direct')).recipientConversationId, 1)
  assert.deepEqual(f.sent.map(d => d.id), [2, 2, 1])
  await h.host.enable(scope.pluginId)
  await Promise.all([
    h.dispatchEvent('plugin.changed', { plugin: { id: scope.pluginId } }),
    h.directoryChanged(),
  ])
  await f.drain()
  assert.equal((await h.report(scoped.workId, 'ready')).recipientConversationId, 1)
  await h.accept(scoped.workId,report.reportId,1)
  await h.host.disable(COLLABORATION_PLUGIN_ID)
  await h.host.enable(COLLABORATION_PLUGIN_ID)
  assert.deepEqual(f.sent.map(d => d.id), [2, 2, 1, 1])
  assert.equal((await h.detail(scoped.workId)).reports[0]?.recipientConversationId, 1)
})

dispatchTest('隐式新会话更换范围后不能借重试变成跨范围投递', async ({ f, h }) => {
  f.options.before = async () => { throw new Error('failed before admission') }
  const input = { text: 'new', requestId: 'reserved' }
  await assert.rejects(h.dispatch(input), /failed before admission/)
  const target = (await h.detail()).targetConversationId
  f.members.set(target, { id: 'other', workspaces: [] })
  f.options.before = async () => {}
  await assertRejectsCode(() => h.dispatch(input), 'dispatch_scope_changed')
  assert.equal(f.sent.length, 0)
  assert.equal(h.createdConversations.length, 1)
})

dispatchTest('跨范围自动阻塞回报不转发目标的错误内容或无关条目', async ({ f, h }) => {
  const { workId } = await h.dispatch({ ...request, targetConversationId: 5 })
  const meta = f.sent[0]!.opts.meta
  const conversation = h.conversations.get(5)!
  await h.host.runHook('turn_settled', {
    conversation: { ...conversation, lastEntryId: 42 }, inputs: [{ id: f.sent[0]!.opts.requestId, origin: 'agent', text: 'x', meta, createdAt: 2 }],
    outcome: 'failed', error: 'other private context', settledAt: 3,
  })
  const report = (await h.detail(workId)).reports[0]!
  assert.equal(report.kind, 'blocked')
  assert.equal(report.entryId, undefined)
  assert.equal(h.coordination.projection()?.[0]?.executionFailed, true)
  assert.equal(h.coordination.needsAttention(5), true)
  assert.equal(h.coordination.needsAttention(5, scope), false)
  await h.track(5, 'resolved')
  await h.upsert(5, { status: 'working', quiet: true, doing: 'private work', unread: true })
  const activity = await h.activity({ range: 'global', rootId: 5 })
  assert.equal(activity.items[0]?.bucket, 'needs_attention')
  assert.equal(activity.items[0]?.tracking, 'resolved')
  assert.doesNotMatch(JSON.stringify(activity), /private work|private context/)
  const other = await h.dispatch({ ...request, requestId: 'blocked' })
  await h.report(other.workId, 'Owner can retry', { kind: 'blocked' })
  const first = await h.query({ limit: 1 })
  assert.equal(first.total, 2)
  assert.equal(first.items[0]?.executionFailed, true)
  assert.doesNotMatch(report.summary, /private context/)
  assert.doesNotMatch(f.sent.at(-1)!.text, /private context/)
})

dispatchTest('执行会话删除后，交接验收仍可重试，最后一个责任会话删除才清理', async ({ f, h }) => {
  const { workId } = await h.dispatch()
  await h.upsert(1, { status: 'working' })
  await h.report(workId, 'verified')
  await h.remove(2)
  await assertRejectsCode(() => h.dispatch(), 'dispatch_closed', 409)
  assert.ok(h.coordination.pending(1))
  assert.deepEqual(await h.list({ scope, orderBy: 'resultAt' }), { total: 0, items: [], unavailable: [] })
  const item = await h.takeover(workId, 3, 1)
  await h.directoryChanged()
  await f.drain()
  assert.deepEqual(f.sent.map(d => d.id), [2, 3])
  assert.equal(item.phase, 'review')
  assert.deepEqual(item.operations, ['takeover', 'accept', 'cancel'])
  await h.accept(workId, item.reportId!, 3)
  assert.equal(h.coordination.pending(1), false)
  await assertRejectsCode(() => h.dispatch(), 'dispatch_closed', 409)
  await h.remove(1)
  const next = await f.restart(h)
  assert.equal((await next.accept(workId, item.reportId!, 3)).phase, 'completed')
  assert.equal((await next.detail()).decision?.actor, 3)
  await next.remove(3)
  assert.equal((await next.list()).total, 0)
})

dispatchTest('协作插件停用期间范围被删除，复启后保留成果，不向已迁出的发起人发送', async ({ f, h }) => {
  const { workId } = await h.dispatch()
  await h.upsert(1, { status: 'working' })
  await h.report(workId, 'verified')
  await h.host.disable(COLLABORATION_PLUGIN_ID)
  f.members.clear()
  f.store.get = () => undefined
  await h.host.enable(COLLABORATION_PLUGIN_ID)
  const { reports } = await h.detail(workId)
  assert.equal(reports[0]?.delivery, 'stored')
  assert.equal(reports[0]?.recipientConversationId, undefined)
  assert.equal((await h.query()).unavailable.length, 0)
  assert.deepEqual((await h.query({ includeClosed: true })).unavailable, [workId])
  assert.equal((await h.detail(workId)).phase, 'cancelled')
  assert.equal(f.sent.length, 1)
})

dispatchTest('an unrelated input cannot settle a request by copying its metadata', async ({ f, h }) => {
  await h.dispatch()
  const { meta, requestId } = f.sent[0]!.opts
  const fail = (id: string) => h.host.runHook('turn_settled', {
    conversation: h.conversations.get(2)!, inputs: [{ id, origin: 'agent', text: 'other', meta, createdAt: 2 }],
    outcome: 'failed', error: 'private details', settledAt: 3,
  })
  await fail('unrelated')
  assert.equal(f.sent.length, 1)
  await fail(requestId)
  assert.equal(f.sent.length, 2)
  assert.equal(h.coordination.latest(2)?.kind, 'blocked')
})

dispatchTest('reactivation respects manual follow-up edits and revokes stale capability references', async ({ f, h }) => {
  await h.dispatch()
  const second = await h.dispatch({ ...request, requestId: 'another', targetConversationId: 3 })
  await h.track(2, null)
  await h.track(3, 'resolved')
  const prior = h.coordination
  await h.host.disable(COLLABORATION_PLUGIN_ID)
  await h.host.enable(COLLABORATION_PLUGIN_ID)
  assert.equal(f.tracking.get(2), undefined)
  assert.equal(f.tracking.get(3), 'resolved')
  assert.throws(() => prior.instruction(3), { code: 'plugin_context_expired' })
  assert.equal((await h.list({ workId: second.workId })).total, 1)
})

test('scoped requests cannot deliver to a moved sender or carry a moved target’s error on recovery', async t => {
  for (const moved of [2, 3]) {
    const f = fixture(t), h = await f.boot()
    const { workId } = await h.dispatch(request, 3)
    const key = `2/${f.sent[0]!.opts.requestId}`
    if (moved === 3) {
      await h.upsert(3, { status: 'working' })
      assert.equal((await h.report(workId, 'Private result')).delivery, 'pending')
      h.conversations.get(3)!.status = 'idle'
    } else {
      f.submissions.set(key, { ...f.submissions.get(key)!, status: 'unanswered' })
      Object.assign(h.conversations.get(2)!, { lastError: 'other project error', lastEntryId: 77, status: 'error' })
    }
    await h.host.dispose()
    f.members.set(moved, { id: 'other', workspaces: [] })
    const next = await f.boot()
    assert.equal(f.sent.length, 1)
    const task = await next.detail()
    if (moved === 3) assert.equal(task.reports[0]?.delivery, 'stored')
    else assert.equal(task.phase, 'cancelled')
    assert.doesNotMatch(JSON.stringify(task), /other project error/)
    assert.equal(next.coordination.pending(2), false)
  }
})

dispatchTest('a pending result remains inspectable by the target when a direct sender has gone away', async ({ standalone: h }) => {
  const { workId } = await h.dispatch()
  await h.remove(1)
  const report = await h.report(workId, 'Verified')
  assert.equal(report.delivery, 'pending')
  assert.equal((await h.detail()).reports[0]?.summary, 'Verified')
  assert.deepEqual(await h.report(workId, 'Verified'), report)
  await h.remove(2)
  assert.equal((await h.list()).total, 0)
})

dispatchTest('withdrawing the last ordinary queued input wakes just the affected recipient’s pending reports', async ({ f, standalone: h }) => {
  const { workId } = await h.dispatch()
  f.options.before = async () => { throw new HelmxError('conversation_busy', 'queued', 409) }
  assert.equal((await h.report(workId, 'Ready')).delivery, 'pending')
  f.options.before = async () => {}
  const live = (queuedInputs: unknown[]) => h.dispatchEvent('conversation.live', { live: { conversationId: 1, queuedInputs } })
  await live([{ id: 42 }])
  assert.equal(f.sent.length, 1)
  await live([])
  assert.equal(f.sent.length, 2)
  assert.equal((await h.detail()).reports[0]?.delivery, 'delivered')
})

dispatchTest('a deletion queued during a scope provider change reacquires its lock and marks interrupted work', async ({ f, h }) => {
  // Keep the surviving sender independent across the directory change.
  f.members.delete(1)
  await h.host.disable(scope.pluginId)
  const first = await h.dispatch()
  const entered = deferred(), release = deferred()
  f.options.before = async () => { entered.resolve(); await release.promise }
  const sending = h.dispatch({ ...request, requestId: 'other', targetConversationId: 5 })
  await entered.promise
  const deleting = h.remove(2)
  try { await h.host.enable(scope.pluginId) } finally { release.resolve() }
  await Promise.all([assertRejectsCode(() => sending, 'dispatch_scope_changed'), deleting])
  assert.equal(f.sent.length, 1)
  await f.drain()
  assert.equal((await h.detail(first.workId)).phase, 'blocked')
  assert.ok(h.coordination.pending(1))
  assert.ok(!h.emittedEvents.some(e => e.type === 'notification'))
})

dispatchTest('回报翻页锚定最后一项，新增和移出目标都不会挤掉尚未查看的结果', async ({ f, h, onTestFinished }) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100)
  onTestFinished(() => { clock.mockRestore() })
  const query = { scope, orderBy: 'resultAt', limit: 1 }
  const older = await h.dispatch({ ...request, text: 'a'.repeat(32000) })
  await h.report(older.workId, 'b'.repeat(8000))
  clock.mockReturnValue(200)
  const top = await h.dispatch({ ...request, targetConversationId: 3, requestId: 'top' })
  await h.report(top.workId, 'top', {}, 3)
  const afterResult = { createdAt: 200, workId: top.workId }
  assert.deepEqual((await h.list(query)).items.map(d => d.workId), [top.workId])
  clock.mockReturnValue(300)
  const inserted = await h.dispatch({ ...request, requestId: 'inserted' })
  await h.report(inserted.workId, 'inserted')
  const get = vi.spyOn(f.store, 'get'), resolve = vi.spyOn(f.store, 'resolve')
  assert.deepEqual(await h.list({ ...query, limit: 0 }), { total: 3, items: [], unavailable: [] })
  assert.equal(get.mock.calls.length, 1)
  assert.equal(resolve.mock.calls.length, 0)
  const next = await h.list({ ...query, afterResult })
  assert.deepEqual(next.items.map(d => d.workId), [older.workId])
  assert.ok(JSON.stringify(next).length < 1024)
  f.members.delete(3)
  assert.deepEqual(await h.list({ ...query, afterResult }), next)
  const full = await h.detail(older.workId)
  assert.equal(full.text.length, 32000)
  assert.equal(full.reports[0]?.summary.length, 8000)
  await assertRejectsCode(() => h.list({ afterResult }), 'validation_error')
  await assertRejectsCode(() => h.list({ ...query, afterResult, offset: 1 }), 'validation_error')
})

dispatchTest('pending delivery diagnostics and history removal publish revisions only for visible changes', async ({ f, standalone: h }) => {
  const { workId } = await h.dispatch()
  await h.upsert(1, { status: 'working' })
  assert.equal((await h.report(workId, 'ready')).delivery, 'pending')
  const busy = h.revision()
  await h.upsert(1, { status: 'working' })
  assert.equal(h.revision(), busy)
  await h.upsert(1, { status: 'idle', nodeId: 'offline' })
  assert.match((await h.detail()).reports[0]!.error!, /node_offline/)
  assert.equal(h.revision(), busy + 1)
  await h.upsert(1, { status: 'idle', nodeId: 'remote' })
  const delivered = h.revision()
  await h.remove(1)
  const orphan = (await h.query({},2)).items[0]!
  assert.equal(orphan.phase,'review')
  assert.equal(orphan.ownerConversationId,undefined)
  assert.equal(h.revision(), delivered + 1)
})

dispatchTest('自动提问解除只更新对应委托，重放保留历史，不恢复过期阻塞或覆盖手动阻塞', async ({ f, standalone: h }) => {
  const first = await h.dispatch()
  const second = await h.dispatch({ ...request, requestId: 'other' })
  const completedKey = `2/${f.sent[0]!.opts.requestId}`
  f.submissions.set(completedKey, { ...f.submissions.get(completedKey)!, status: 'done' })
  await h.report(first.workId, 'Manual blocker', { kind: 'blocked' })
  await h.upsert(2, { status: 'blocked', pendingAskCount: 1, pendingAskSince: 5 })
  const blocked = await h.detail(second.workId)
  assert.equal(blocked.phase, 'blocked')
  assert.equal(blocked.independent, undefined)
  assert.equal(blocked.reports[0]!.automaticAsk, true)
  assert.ok(!('askKey' in blocked.reports[0]!))
  assert.equal(f.sent.length, 4)
  const replay = await f.restart(h, false)
  const before = replay.revision()
  await replay.upsert(2, { status: 'working', pendingAskCount: 0, pendingAskSince: undefined })
  await replay.upsert(2, { status: 'done' })
  assert.deepEqual(replay.revisions.slice(before), [second.workId])
  const released = await replay.detail(second.workId)
  assert.equal(released.phase, 'active')
  assert.deepEqual(released.reports, blocked.reports)
  assert.equal((await replay.detail(first.workId)).phase, 'blocked')
  assert.equal(replay.coordination.latest(2)?.summary, 'Manual blocker')
  assert.ok(replay.coordination.instruction(2)?.includes(second.workId))
  assert.deepEqual(await replay.dispatch({ ...request, requestId: 'other' }), second)
  assert.equal(f.sent.length, 4)
  const restarted = await f.restart(replay, false)
  assert.deepEqual((await restarted.detail(second.workId)), released)
  assert.equal(f.sent.length, 4)
})

dispatchTest('远程登记、查看、修订、等待和验收按指定参与方操作，保留实际调用会话', async ({ h, f }) => {
  const { workId } = await h.work('create', { conversationId: 2, title: 'Check', text: 'Check', requestId: 'create' }, 3)
  assert.equal((await h.query({ conversationId: 2 }, 3)).items[0]?.workId, workId)
  const mutation = { workId, conversationId: 2, expectedOwnerVersion: 0, expectedRevision: 1 }
  await h.work('wait', { ...mutation, requestId: 'wait', wait: { kind: 'message' } }, 3)
  const amend = { ...mutation, requestId: 'edit', operation: 'amend', text: 'Check more' }
  await h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'work_update', amend,
    { conversationId: 3, turnInputs: [{ id: 'third', origin: 'human' }] }, { surface: 'run_action' })
  assert.equal(f.sent[0]?.id, 2)
  const { reportId } = await h.report(workId, 'done', { conversationId: 2, revision: 2 }, 3)
  const accept = { ...mutation, reportId, expectedRevision: 2, requestId: 'accept', operation: 'accept' }
  assert.equal((await h.work('update', accept, 3)).phase, 'completed')
  const record = await h.detail()
  assert.deepEqual(record.changes?.map(c => c.actor), [3, 3, 3])
  assert.equal(record.reports[0]?.reportedByConversationId, 3)
  assert.equal(record.decision?.actor, 3)
  assert.equal(record.ownerConversationId, 2)
})

dispatchTest('本地执行者仅在自己仍负责时可以验收，交接后不能切换参与方代签', async ({ h }) => {
  const local = (requestId: string) => h.work('create', { title: 'local', text: 'local', requestId }, 2)
  const own = await local('own')
  const ownReport = await h.report(own.workId, 'done')
  assert.equal((await h.accept(own.workId, ownReport.reportId, 2)).phase, 'completed')
  const { workId } = await local('transfer')
  await h.takeover(workId, 3, 2)
  const { reportId } = await h.report(workId, 'ready')
  await assertRejectsCode(() => h.work('update', {
    workId, reportId, conversationId: 3, operation: 'accept', requestId: 'self', expectedOwnerVersion: 1, expectedRevision: 1,
  }, 2), 'self_mutation_forbidden')
  assert.equal((await h.accept(workId, reportId, 3)).phase, 'completed')
})

dispatchTest('委托执行方不能通过切换参与方验收自己的报告', async ({ h }) => {
  const { workId } = await h.dispatch()
  const { reportId } = await h.report(workId, 'ready')
  await assertRejectsCode(() => h.work('update', {
    workId, reportId, conversationId: 1, operation: 'accept', requestId: 'self', expectedOwnerVersion: 0, expectedRevision: 1,
  }, 2), 'self_mutation_forbidden')
  assert.equal((await h.accept(workId, reportId)).phase, 'completed')
})

dispatchTest('递归停止先核对整棵工作树，拒绝自毁不会改变父工作或其他子工作', async ({ h }) => {
  const { workId } = await h.work('create', { title: 'root', text: 'root', requestId: 'root' })
  await h.dispatch({ ...request, targetConversationId: 3, requestId: 'other', parentWorkId: workId })
  const child = await h.dispatch({ ...request, parentWorkId: workId })
  const before = await h.list()
  const runSubmissionId = before.items.find(row => row.workId === child.workId)!.submissionId
  assert.ok(runSubmissionId)
  await h.upsert(2, { status: 'working', runSubmissionId })
  const initial = await h.list()
  for (const operation of ['pause', 'cancel']) {
    await assertRejectsCode(() => h.work('update', { workId, conversationId: 1, expectedOwnerVersion: 0, expectedRevision: 1, operation, requestId: operation }, 2), 'self_mutation_forbidden')
    assert.deepEqual(await h.list(), initial)
  }
})

dispatchTest('指定负责人不能让执行会话中止自己的回合', async ({ h }) => {
  const { workId } = await h.dispatch()
  await h.upsert(2, { status: 'working', runSubmissionId: 1 })
  const input = { workId, conversationId: 1, expectedOwnerVersion: 0, expectedRevision: 1, operation: 'cancel', requestId: 'stop' }
  await assertRejectsCode(() => h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'work_update', input, { conversationId: 2 },
    { surface: 'http', authKind: 'process' }), 'self_mutation_forbidden')
  assert.equal((await h.query({ workId })).items[0]?.phase, 'active')
})

dispatchTest('第三个会话按原会话名或编号找到工作，查询不转移验收责任', async ({ h, f }) => {
  await h.upsert(2, { title: '移动端布局' })
  const { workId } = await h.dispatch({ ...request, text: '调整输入框' })
  const global = (q: string) => h.query({ range: 'global', q }, 3)
  assert.equal((await h.query({ q: '移动端' }, 3)).total, 0)
  for (const q of ['移动端', '#1', '#2', '调整']) {
    const page = await global(q)
    assert.equal(page.total, 1)
    assert.equal(page.items[0]?.ownerConversationId, 1)
  }
  assert.equal((await global('#3')).total, 0)
  const change = { workId, requestId: 'edit', expectedOwnerVersion: 0, expectedRevision: 1, operation: 'amend', text: '覆盖横屏' }
  await assertRejectsCode(() => h.work('update', change, 3), 'conversation_scope_violation')
  assert.equal(f.sent.length, 1)
  await h.takeover(workId, 3, 1)
  assert.equal((await global('#3')).items[0]?.ownerConversationId, 3)
  await assertRejectsCode(() => h.work('update', change, 3), 'work_owner_conflict')
  assert.equal((await h.work('update', { ...change, expectedOwnerVersion: 1 }, 3)).revision, 2)
  assert.equal((await global('横屏')).items[0]?.workId, workId)
  assert.equal(f.sent.at(-1)?.id, 2)
  assert.equal((await h.list()).total, 1)
})

dispatchTest('列表不读取历史。详情按同一版本返回证据、负责人、可用操作，迟到的旧版结果不能替换或验收', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  const update = { workId, expectedRevision: 1, expectedOwnerVersion: 0, operation: 'amend', text: '再核对投递结果'.repeat(50) + '末尾补充要求', requestId: 'v2' }
  const [a, b] = await Promise.allSettled([h.work('update', update), h.work('update', { ...update, requestId: 'other', text: '竞争修改' })])
  assert.ok(a.status === 'fulfilled' && b.status === 'rejected' && b.reason.code === 'work_revision_conflict')
  const result = await h.report(workId, '验证完成', { revision: 2, evidence: [{ conversationId: 2, entryId: 23 }] })
  const old = await h.report(workId, '旧结论', { revision: 1, requestId: 'late' })
  const next = await f.restart(h)
  const history = vi.spyOn(next.ledger, 'history')
  const changes = vi.spyOn(next.ledger, 'changes')
  const issues = vi.spyOn(next.ledger, 'deliveryIssues')
  const filters = { scope, sourceConversationId: 1, targetConversationId: 2, ownerConversationId: 1 }
  const [summary] = (await next.list({ ...filters, orderBy: 'resultAt' })).items
  assert.ok(summary && summary.reportId === result.reportId && summary.operations.includes('accept'))
  assert.deepEqual((await next.query({ q: '验证完成' })).items, [summary])
  assert.deepEqual((await next.query({ q: '末尾补充要求' })).items, [summary])
  assert.equal((await next.list({ ...filters, ownerConversationId: 3 })).total, 0)
  for (const field of ['text', 'reports', 'changes', 'deliveryIssues']) assert.ok(!(field in summary))
  for (const read of [history, changes, issues]) assert.equal(read.mock.calls.length, 0)
  const detail = await next.host.invokeAction(COLLABORATION_PLUGIN_ID, 'work_detail', { workId, ...filters, resultOnly: true }) as WorkDetail
  for (const read of [history, changes, issues]) assert.equal(read.mock.calls.length, 1)
  assert.deepEqual(detail.operations, summary.operations)
  assert.equal(detail.reportId, result.reportId)
  assert.equal(detail.reportAt, detail.reports[0]?.createdAt)
  assert.deepEqual(detail.reports.map(r => r.reportId), [result.reportId, old.reportId])
  assert.equal(detail.reports[0]?.evidence?.[0]?.entryId, 23)
  assert.equal(detail.changes[0]?.text, update.text)
  const accept = { workId, expectedRevision: 2, expectedOwnerVersion: 0, requestId: 'accept', operation: 'accept' }
  await assertRejectsCode(() => next.work('update', { ...accept, reportId: old.reportId }), 'work_conflict')
  assert.equal((await next.work('update', { ...accept, reportId: detail.reportId })).phase, 'completed')
})

dispatchTest('执行详情按工作版本核对，空闲编组不显示为运行，验收仍保护未关闭的执行', async ({ h }) => {
  const { workId } = await h.dispatch()
  const current = { workId, revision: 1, id: 'board', title: 'Review', kind: 'swarm', status: 'idle', childConversationIds: [4] }
  let calls = 0
  await h.host.register({ id: 'test:activity', definePlugin(ctx) {
    ctx.provide(CONVERSATION_ACTIVITY_CAPABILITY_ID, { activityDocs: ['runs'], active() {
      calls++
      return [
        { conversationId: 2, execution: current },
        { conversationId: 2, execution: { ...current, id: 'old', revision: 2, status: 'running' } },
        { conversationId: 3, execution: { ...current, id: 'foreign', status: 'running' } },
      ]
    } })
  } })
  const notify = () => h.dispatchEvent('plugin.session_doc.updated', { doc: { pluginId: 'test:activity', name: 'runs', conversationId: 2 } })
  await notify()
  calls = 0
  const [summary] = (await h.query()).items
  assert.equal(calls, 1)
  assert.ok(summary && !summary.hasRunningExecution && !('executions' in summary))
  const detail = await h.detail(workId)
  assert.equal(calls, 2)
  assert.deepEqual(detail.executions, [current, { ...current, id: 'old', revision: 2, status: 'running' }])
  assert.ok(!h.coordination.instruction(2)?.includes('childConversationIds'))
  const before = h.revision()
  calls = 0
  const scan = vi.spyOn(h.ledger.open, Symbol.iterator)
  current.status = 'running'
  await notify()
  await notify()
  assert.equal(calls, 2)
  assert.equal(scan.mock.calls.length, 0)
  scan.mockRestore()
  assert.deepEqual(h.revisions.slice(before), [workId])
  assert.deepEqual((await h.detail(workId)).runIds, ['board', 'old'])
  current.status = 'idle'
  await h.report(workId, 'ready')
  const review = await h.detail(workId)
  assert.equal(review.phase, 'review')
  assert.ok(!review.operations.includes('accept'))
  await h.host.disable('test:activity')
  assert.equal((await h.detail(workId)).executions, undefined)
})

dispatchTest('停止等待后子会话变化和执行结束仍使历史详情失效，重复角标不发通知', async ({ h }) => {
  const { workId } = await h.dispatch()
  const run = { workId, revision: 1, id: 'run', title: 'Build', kind: 'workflow', status: 'running', childConversationIds: [4] }
  let running = true
  await h.host.register({ id: 'test:activity', definePlugin(ctx) {
    ctx.provide(CONVERSATION_ACTIVITY_CAPABILITY_ID, { activityDocs: ['runs'], active: () => running ? [{ conversationId: 2, execution: run }] : [] })
  } })
  const notify = () => h.dispatchEvent('plugin.session_doc.updated', { doc: { pluginId: 'test:activity', name: 'runs', conversationId: 2 } })
  await notify()
  await h.work('update', { workId, operation: 'stop_waiting', expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'stop' })
  assert.equal(h.ledger.open.size, 0)
  assert.deepEqual((await h.detail(workId)).executions, [run])
  const before = h.revision()
  run.childConversationIds = []
  await notify()
  await notify()
  assert.deepEqual(h.revisions.slice(before), [workId])
  running = false
  await notify()
  assert.deepEqual(h.revisions.slice(before), [workId, workId])
  assert.equal((await h.detail(workId)).executions, undefined)
})

dispatchTest('验收时重新核实在途执行、审批和执行目录，不能沿用详情中的旧操作', async ({ h }) => {
  const { workId } = await h.dispatch()
  const { reportId } = await h.report(workId, 'verified')
  assert.ok((await h.detail(workId)).operations.includes('accept'))
  let state: 'running' | 'idle' | 'missing' | 'done' = 'running'
  await h.host.register({
    id: 'test:activity', definePlugin(ctx) {
      ctx.provide(CONVERSATION_ACTIVITY_CAPABILITY_ID, {
        activityDocs: [],
        active() {
          if (state === 'missing') throw new Error('Execution unavailable')
          return state === 'done' ? [] : [{ conversationId: 2, execution: {
            workId, revision: 1, id: 'run-1', title: 'check', kind: 'swarm', status: state, childConversationIds: [4],
          } }]
        },
      })
    },
  })
  assert.deepEqual((await h.detail(workId)).runIds, ['run-1'])
  assert.equal((await h.detail(workId)).hasRunningExecution, true)
  assert.equal((await h.activity({ conversationIds: [2] })).items[0]?.bucket, 'running')
  state = 'idle'
  const idle = await h.detail(workId)
  assert.deepEqual(idle.runIds, ['run-1'])
  assert.equal(idle.hasRunningExecution, undefined)
  assert.equal((await h.activity({ conversationIds: [2] })).items[0]?.bucket, 'idle')
  await assertRejectsCode(() => h.accept(workId, reportId), 'work_conflict')
  await h.dispatchEvent('ask.upsert', { type: 'ask.upsert', ask: { id: 'approve', status: 'pending', conversationId: 4 } })
  const waiting = await h.detail(workId)
  assert.equal(waiting.phase, 'waiting')
  assert.equal(waiting.ask?.askId, 'approve')
  assert.ok(!waiting.operations.includes('accept'))
  await h.dispatchEvent('ask.resolved', { type: 'ask.resolved', askId: 'approve' })
  state = 'missing'
  const missing = await h.detail(workId)
  assert.ok(!missing.operations.includes('accept') && missing.unavailable.some(s => s.includes('Execution unavailable')))
  await assertRejectsCode(() => h.accept(workId, reportId), 'work_conflict')
  state = 'done'
  assert.equal((await h.accept(workId, reportId)).phase, 'completed')
})

for (const mark of [null, 'open', 'resolved'] as const) dispatchTest(`派工、停止等待和重启保留手动标记 ${mark}`, async ({ h, f }) => {
  await h.track(2, mark)
  const { workId } = await h.dispatch()
  await h.dispatch({ ...request, requestId: 'other' })
  assert.equal(f.tracking.get(2), mark ?? undefined)
  const input = { workId, operation: 'stop_waiting', requestId: 'stop', expectedRevision: 1, expectedOwnerVersion: 0 }
  await h.work('update', input)
  const next = await f.restart(h)
  assert.equal(f.tracking.get(2), mark ?? undefined)
  assert.equal((await next.work('update', input)).stoppedWaiting, true)
  assert.equal((await next.detail(workId)).changes.length, 1)
  await next.track(2, 'open')
  await f.restart(next)
  assert.equal(f.tracking.get(2), 'open')
})

dispatchTest('撤回后关闭落盘前中断，恢复期间重新设置的手动跟进不随旧命令清除', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  const input = { workId, operation: 'stop_waiting', requestId: 'stop', expectedRevision: 1, expectedOwnerVersion: 0 }
  const save = h.ledger.save
  vi.spyOn(h.ledger, 'save').mockImplementation(task => {
    if (task.state === 'closed') throw new Error('interrupted before close')
    return save(task)
  })
  await assert.rejects(h.work('update', input), /interrupted before close/)
  assert.equal(f.tracking.get(2), undefined)
  f.options.failLookup = true
  const next = await f.restart(h)
  assert.equal((await next.detail(workId)).phase, 'uncertain')
  await next.track(2, 'open')
  f.options.failLookup = false
  const recovered = await f.restart(next)
  assert.equal((await recovered.work('update', input)).stoppedWaiting, true)
  assert.equal((await recovered.detail(workId)).changes.length, 1)
  assert.equal(f.tracking.get(2), 'open')
})

async function queuedDispatch(h: DispatchHost, f: DispatchFixture) {
  f.options.after = async ({ id, opts }) => {
    const key = `${id}/${opts.requestId}`
    f.submissions.set(key, { ...f.submissions.get(key)!, status: 'queued' })
  }
  const { workId } = await h.dispatch()
  f.options.after = async () => {}
  const key = `2/${f.sent[0]!.opts.requestId}`
  const receipt = f.submissions.get(key)!
  f.options.withdraw = async (id, submissionId) => {
    assert.deepEqual([id, submissionId], [2, receipt.id])
    f.submissions.set(key, { ...receipt, status: 'unanswered', unplaced: true })
    return 'withdrawn'
  }
  return { workId, key, receipt }
}

for (const placed of [false, true]) dispatchTest(`停止等待撤回响应丢失后按回执恢复，已转在途 ${placed}`, async ({ h, f }) => {
  const { workId, key, receipt } = await queuedDispatch(h, f)
  const input = { workId, operation: 'stop_waiting', text: 'end follow-up', requestId: 'stop', expectedRevision: 1, expectedOwnerVersion: 0 }
  const withdraw = f.options.withdraw
  const flushes = f.kv.flushCount
  let head: unknown
  let calls = 0
  f.options.withdraw = async (id, submissionId) => {
    assert.ok(f.kv.flushCount > flushes)
    head = f.kv.getParsed(COLLABORATION_PLUGIN_ID, 'work', workId)
    calls++
    if (placed) {
      f.submissions.set(key, { ...receipt, status: 'placed' })
      Object.assign(h.conversations.get(2)!, { status: 'working', runSubmissionId: receipt.id })
    } else await withdraw(id, submissionId)
    throw new Error('lost withdrawal response')
  }
  await assert.rejects(h.work('update', input), /lost withdrawal response/)
  await h.host.dispose()
  // Restore only the head durable at withdrawal, before the caller could handle the error.
  f.kv.setParsed(COLLABORATION_PLUGIN_ID, 'work', workId, head)
  const next = await f.boot()
  const detail = await next.detail(workId)
  assert.equal(detail.stoppedWaiting, true)
  assert.deepEqual(detail.changes.map(c => [c.operation, c.text]), [['stop_waiting', input.text]])
  assert.equal((await next.work('update', input)).stoppedWaiting, true)
  await assertRejectsCode(() => next.work('update', { ...input, text: 'other' }), 'request_id_conflict')
  assert.equal(calls, 1)
  if (placed) assert.equal(next.conversations.get(2)!.runSubmissionId, receipt.id)
  assert.equal(f.tracking.get(2), undefined)
  assert.equal(f.tracking.get(3), undefined)
})

dispatchTest('停止等待在回执暂不可查时保留意图，只有原命令可继续撤回', async ({ h, f }) => {
  const { workId, key, receipt } = await queuedDispatch(h, f)
  const input = { workId, operation: 'stop_waiting', requestId: 'stop', expectedRevision: 1, expectedOwnerVersion: 0 }
  f.options.failLookup = true
  await assert.rejects(h.work('update', input), /lookup failed/)
  const next = await f.restart(h)
  const pending = await next.detail(workId)
  assert.equal(pending.phase, 'uncertain')
  assert.match(pending.summary, /lookup failed/)
  assert.deepEqual(pending.changes, [])
  assert.deepEqual(pending.operations, ['stop_waiting'])
  await assertRejectsCode(() => next.work('update', { ...input, operation: 'cancel' }), 'request_id_conflict')
  await assertRejectsCode(() => next.takeover(workId, 3, 1), 'work_conflict')
  f.options.failLookup = false
  f.options.withdraw = async () => {
    f.submissions.set(key, { ...receipt, status: 'placed' })
    Object.assign(next.conversations.get(2)!, { status: 'working', runSubmissionId: receipt.id })
    return 'already_placed'
  }
  assert.equal((await next.work('update', input)).stoppedWaiting, true)
  assert.equal(next.conversations.get(2)!.runSubmissionId, receipt.id)
  assert.equal((await next.detail(workId)).changes.length, 1)
})

dispatchTest('停止等待不能将已排队的修订回执缺失当作撤回成功', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  f.options.after = async ({ id, opts }) => {
    const key = `${id}/${opts.requestId}`
    f.submissions.set(key, { ...f.submissions.get(key)!, status: 'queued' })
  }
  await h.work('update', { workId, operation: 'amend', requestId: 'edit', text: 'edit', expectedRevision: 1, expectedOwnerVersion: 0 })
  const key = `2/${f.sent[1]!.opts.requestId}`
  const receipt = f.submissions.get(key)!
  f.submissions.delete(key)
  const input = { workId, operation: 'stop_waiting', requestId: 'stop', expectedRevision: 2, expectedOwnerVersion: 0 }
  await assertRejectsCode(() => h.work('update', input), 'work_conflict')
  assert.equal((await h.detail()).phase, 'uncertain')
  f.submissions.set(key, { ...receipt, status: 'unanswered', unplaced: true })
  const next = await f.restart(h)
  assert.equal((await next.work('update', input)).stoppedWaiting, true)
  assert.equal(f.sent.length, 2)
})

dispatchTest('暂停撤回排队输入后，旧版证据只追加历史，不关闭或唤醒新版工作', async ({ h, f }) => {
  const { workId } = await queuedDispatch(h, f)
  const base = { workId, expectedOwnerVersion: 0 }
  await h.work('update', { ...base, operation: 'pause', expectedRevision: 1, requestId: 'pause' })
  const late = { requestId: 'late', evidence: [{ conversationId: 2, entryId: 10 }] }
  await assertRejectsCode(() => h.report(workId, 'bad', { evidence: [{ conversationId: 3, entryId: 10 }] }), 'work_conflict')
  const report = await h.report(workId, 'late', late)
  assert.equal(report.delivery, 'stored')
  assert.equal((await h.detail(workId)).phase, 'paused')
  const next = await f.restart(h)
  await next.work('update', { ...base, operation: 'resume', expectedRevision: 2, requestId: 'resume' })
  f.options.failLookup = true
  assert.equal((await next.report(workId, 'late', late)).reportId, report.reportId)
  assert.equal((await next.report(workId, 'more')).delivery, 'stored')
  const detail = await next.detail(workId)
  assert.equal(detail.phase, 'active')
  assert.equal(detail.revision, 3)
  assert.equal(detail.reports.length, 2)
  assert.equal(f.sent.length, 2)
  f.options.failLookup = false
  await next.upsert(1, { status: 'working' })
  const current = await next.report(workId, 'done', { revision: 3 })
  assert.equal(current.delivery, 'pending')
  next.conversations.get(1)!.status = 'idle'
  await next.report(workId, 'late', late)
  assert.equal(f.sent.length, 2)
  assert.equal((await next.detail(workId)).delivery, 'pending')
  await next.upsert(1, { status: 'idle' })
  assert.equal((await next.detail(workId)).delivery, 'delivered')
})

dispatchTest('停止等待回报不终止在途回合，重试与重启保留停止原因，负责人往返使旧操作失效', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  const stop = { workId, requestId: 'stop', expectedOwnerVersion: 0, expectedRevision: 1, operation: 'stop_waiting' }
  await h.takeover(workId, 3, 1)
  await h.takeover(workId, 1, 3, 'return', 1)
  await assertRejectsCode(() => h.work('update', stop), 'work_owner_conflict')
  await h.upsert(2, { status: 'working', runSubmissionId: 1 })
  const input = { ...stop, expectedOwnerVersion: 2 }
  const result = await h.work('update', input)
  assert.equal(result.phase, 'cancelled')
  assert.equal(result.stoppedWaiting, true)
  assert.equal(result.next, 'none')
  assert.equal(h.conversations.get(2)?.status, 'working')
  const next = await f.restart(h)
  assert.deepEqual(await next.work('update', input), result)
  assert.deepEqual((await next.detail(workId)).changes.map(c => c.operation), ['takeover', 'takeover', 'stop_waiting'])
  await assertRejectsCode(() => next.report(workId, 'late'), 'dispatch_not_pending')
  assert.equal(f.sent.length, 1)
})

dispatchTest('本地工作不派工，持久保留原要求、修订、旧版证据与当前版验收，回放不会重复执行', async ({ f, h, onTestFinished }) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100)
  onTestFinished(() => { clock.mockRestore() })
  const create = { title:'安装步骤', text:'核对本机安装', requestId:'local' }
  const item = await h.work('create',create,2)
  assert.deepEqual(await h.work('create',create,2),item)
  const {workId} = item
  assert.equal(item.local,true)
  assert.equal(f.sent.length,0)
  assert.equal((await h.query()).total,0)
  assert.equal((await h.query({range:'project',q:'本机'})).total,1)
  await assertRejectsCode(() => h.work('create',{...create,text:'其他'},2),'request_id_conflict')
  const amend = {workId,operation:'amend',text:'也要核对 Windows',expectedOwnerVersion: 0, expectedRevision:1,requestId:'amend'}
  const next = await h.work('update',amend,2)
  assert.equal(next.revision,2)
  assert.equal(f.sent.length,1)
  const restarted = await f.restart(h)
  assert.equal((await restarted.work('update',amend,2)).revision,2)
  await assertRejectsCode(() => restarted.work('update',{...amend,requestId:'stale'},2),'work_revision_conflict')
  assert.equal((await restarted.report(workId,'本机已核实',{entryId:10})).delivery,'stored')
  assert.equal((await restarted.query({workId},2)).items[0]?.phase,'active')
  const report = await restarted.report(workId,'两套都已核对',{revision:2,evidence:[{conversationId:2,entryId:23}]})
  assert.equal(report.delivery,'stored')
  const current = (await restarted.query({workId},2)).items[0]!
  assert.equal(current.phase,'review')
  assert.equal(current.next,'owner')
  const accept = {workId,expectedOwnerVersion: 0, expectedRevision:2,operation:'accept',reportId:report.reportId,requestId:'accept'}
  await assertRejectsCode(() => restarted.work('update',{...accept,reportId:workId},2),'work_conflict')
  assert.equal((await restarted.work('update',accept,2)).phase,'completed')
  assert.equal((await restarted.query({},2)).total,0)
  const read = await f.restart(restarted)
  assert.equal((await read.query({range:'global',phase:'completed'})).total,1)
  const detail = await read.detail(workId)
  assert.equal(detail.text,create.text)
  assert.equal(detail.changes?.[0]?.text,amend.text)
  assert.equal(detail.decision?.reportId,report.reportId)
  assert.deepEqual(detail.reports.map(r => r.revision), [1, 2])
  assert.ok(detail.reports[0]!.createdAt < detail.reports[1]!.createdAt)
  await read.report(workId, '旧版补充', { revision: 1, entryId: 23 })
  const replay = await read.detail(workId)
  assert.deepEqual(replay.reports.map(r => r.revision), [1, 2, 1])
  assert.equal(replay.decision?.reportId, report.reportId)
  assert.equal(f.sent.length,1)
})

dispatchTest('同一会话多件事分别认领、退回补证与验收，禁止代签、冒用证据或循环派工', async ({ h, f }) => {
  const {workId} = await h.dispatch()
  const other = await h.dispatch({...request,requestId:'other',text:'other'})
  const projected = () => h.coordination.projection()!.find(row => row.workId === workId)!
  assert.equal(projected().submissionId, 1)
  assert.equal(h.coordination.projection()!.find(row => row.workId === other.workId)?.submissionId, 2)
  await assertRejectsCode(() => h.dispatch({...request,targetConversationId:1},2),'work_cycle')
  await assertRejectsCode(() => h.report(workId,'伪造',{evidence:[{conversationId:3,entryId:10}]}),'work_conflict')
  await assertRejectsCode(() => h.report(workId,'无附件',{evidence:[{conversationId:2,artifactId:'missing'}]}),'work_conflict')
  const initial = await h.report(workId,'只测了两档', { entryId: 10 })
  assert.equal(projected().resultEntryId, 10)
  assert.equal(projected().submissionId, undefined)
  assert.equal(f.sent.at(-1)?.opts.quiet,true)
  await assertRejectsCode(() => h.accept(workId, initial.reportId, 2), 'self_mutation_forbidden')
  const next = await h.work('update',{workId,expectedOwnerVersion: 0, expectedRevision:1,operation:'amend',text:'补 320px 测试',requestId:'fix'})
  assert.equal(next.revision,2)
  await assertRejectsCode(() => h.accept(workId,initial.reportId),'work_revision_conflict')
  assert.equal(projected().resultEntryId, undefined)
  assert.equal(projected().submissionId, f.sent.length)
  const verified = await h.report(workId,'三档通过',{revision:2, entryId: 23})
  const late = await h.report(workId,'迟到的第二档截图',{entryId:10})
  assert.equal(late.delivery,'stored')
  assert.equal(projected().resultEntryId, 23)
  assert.equal((await h.query({workId})).items[0]?.reportId,verified.reportId)
  const accepted = await h.work('update',{workId,expectedOwnerVersion: 0, expectedRevision:2,operation:'accept',reportId:verified.reportId,requestId:'checked'})
  assert.equal(accepted.phase,'completed')
  assert.deepEqual((await h.query()).items.map(i => i.workId),[other.workId])
  assert.equal(f.tracking.get(2), undefined)
})

dispatchTest('等待依赖按验收唤醒一次，暂停、取消与重启不能再次触发，拒绝循环等待', async ({ h, f }) => {
  const create = (name: string) => h.work('create',{title:name,text:name,requestId:name},2)
  const a = await create('prepare'), b = await create('review')
  const wait = (worker:WorkSummary,dep:WorkSummary) => h.work('wait',{workId:worker.workId,expectedOwnerVersion: 0, expectedRevision:1,requestId:'wait',wait:{kind:'work',workIds:[dep.workId]}},2)
  assert.equal((await wait(b,a)).next,'event')
  await assertRejectsCode(() => wait(a,b),'work_cycle')
  const change = (operation:string,expectedRevision:number) => ({operation,expectedOwnerVersion: 0, expectedRevision,workId:b.workId,requestId:operation})
  assert.equal((await h.work('update',change('pause',1),2)).phase,'paused')
  const receipt = await h.report(a.workId,'prepared')
  await h.accept(a.workId,receipt.reportId,2)
  assert.equal(f.sent.length,0)
  const next = await f.restart(h)
  await next.work('update',change('resume',2),2)
  await waitFor(() => f.sent.length === 1)
  assert.match(f.sent[0]!.text,/验收/)
  await f.drain()
  const closed = await next.work('update',change('cancel',3),2)
  assert.equal(closed.phase,'cancelled')
  const after = await f.restart(next)
  assert.equal((await after.query({range:'global'})).total,0)
  assert.equal(f.sent.length,1)
})

dispatchTest('长修订跨重启保留全文，只唤醒一次，取消依赖主动解除等待',async ({f,h}) => {
  const initial = await h.work('create',{title:'验收',text:'中文'.repeat(16000),requestId:'initial'})
  const edit = {workId:initial.workId,expectedOwnerVersion: 0, expectedRevision:1,requestId:'long',operation:'amend',text:'改'.repeat(32000)}
  assert.equal((await h.work('update',edit)).revision,2)
  const next = await f.restart(h)
  assert.equal((await next.work('update',edit)).revision,2)
  assert.equal((await next.detail()).changes?.[0]?.text,edit.text)
  const child = await next.work('create',{title:'资料',text:'等待上游',requestId:'child'})
  await next.work('wait',{workId:child.workId,expectedOwnerVersion: 0, expectedRevision:1,wait:{kind:'work',workIds:[initial.workId]},requestId:'wait'})
  await next.work('update',{workId:initial.workId,expectedOwnerVersion: 0, expectedRevision:2,operation:'cancel',requestId:'cancel'})
  await waitFor(()=>f.sent.length===2)
  assert.match(f.sent[1]!.text,/已取消或删除/)
  await f.drain()
  assert.equal((await next.query()).items[0]?.phase,'active')
})

dispatchTest('负责人忙碌时先记两份交付，空闲后只唤醒一次并逐笔验收', async ({ h, f }) => {
  const one = await h.dispatch()
  const two = await h.dispatch({...request,targetConversationId:3,requestId:'two'})
  await h.upsert(1,{status:'working'})
  const a = await h.report(one.workId,'one')
  const b = await h.report(two.workId,'two',{},3)
  assert.equal(f.sent.length,2)
  await h.upsert(1,{status:'done'})
  assert.equal(f.sent.length,3)
  assert.equal(f.sent[2]?.opts.quiet,true)
  for (const id of [a.reportId,b.reportId]) assert.ok(f.sent[2]?.text.includes(id))
  const restarted = await f.restart(h)
  await restarted.accept(one.workId,a.reportId)
  assert.equal((await restarted.query()).items[0]?.reportId,b.reportId)
  assert.equal(f.sent.length,3)
})

dispatchTest('父工作暂停与恢复只影响其派生工作，取消不触及同一会话的另一件事',async ({ h })=>{
  const root = await h.work('create',{title:'parent',text:'parent',requestId:'parent'})
  const child = await h.dispatch({...request,parentWorkId:root.workId})
  const other = await h.dispatch({...request,requestId:'other'})
  for (const [operation,expectedRevision,phase] of [['pause',1,'paused'],['resume',2,'active'],['cancel',3,'cancelled']] as const) {
    await h.work('update',{workId:root.workId,operation,expectedOwnerVersion: 0, expectedRevision,requestId:operation})
    assert.equal((await h.query({workId:child.workId})).items[0]?.phase,phase)
    assert.equal((await h.query({workId:other.workId})).items[0]?.phase,'active')
  }
})

dispatchTest('执行结束缺少交付只提醒一次，再次遗漏转为阻塞，重启不重复提醒',async ({h,f,onTestFinished})=>{
  const item = await h.dispatch()
  const target = h.conversations.get(2)!
  const settle = async (delivery:Delivery) => {
    const requestId = delivery.opts.requestId!
    const key=`2/${requestId}`
    f.submissions.set(key,{...f.submissions.get(key)!,status:'done'})
    await h.host.runHook('turn_settled',{conversation:target,inputs:[{origin:'agent',id:requestId,meta:delivery.opts.meta,text:'work',createdAt:Date.now()}],outcome:'completed',settledAt:Date.now()})
  }
  vi.useFakeTimers({toFake:['Date','setTimeout','clearTimeout']})
  onTestFinished(()=>{vi.useRealTimers()})
  await settle(f.sent[0]!)
  await vi.advanceTimersByTimeAsync(31_000)
  await f.drain()
  assert.equal(f.sent[1]?.opts.meta.reason,'nudge')
  await settle(f.sent[1]!)
  await vi.advanceTimersByTimeAsync(31_000)
  await f.drain()
  assert.equal((await h.query({workId:item.workId})).items[0]?.phase,'blocked')
  vi.useRealTimers()
  await f.restart(h)
  assert.equal(f.sent.filter(d=>d.opts.meta.reason==='nudge').length,1)
})

const targetScope = { ...scope, id: 'other' }
const projectRequest = { text: 'Review the release', targetScope, requestId: 'project' }
function otherProject(f: DispatchFixture) {
  const project: CollaborationScope = {
    id: targetScope.id, defaultProfileId: 'assistant', defaultWorkspaceId: 'repo',
    workspaces: [{ id: 'repo', nodeId: 'remote', cwd: '/other' }],
  }
  f.groups.set(project.id, project)
  f.members.set(5, project)
  return project
}

dispatchTest('按项目锁定已有会话，重试仍命中原委托，回报与修订回到原发起人', async ({ h, f }) => {
  const project = otherProject(f)
  const pinned = { ...projectRequest, targetConversationId: 5, title: '核对构建结果' }
  const [first, second] = await Promise.all([h.dispatch(pinned), h.dispatch(pinned)])
  assert.deepEqual(first, second)
  assert.equal(first.targetConversationId, 5)
  assert.equal(first.scope, undefined)
  assert.equal(first.revision, 1)
  assert.equal(first.next, 'worker')
  assert.equal(h.createdConversations.length, 0)
  assert.equal(f.sent.length, 1)
  assert.deepEqual(f.sent[0]!.opts.meta, {
    renderer: 'collaboration:dispatch', workId: first.workId, sourceConversationId: 1, targetConversationId: 5,
  })
  const detail = await h.detail()
  assert.deepEqual(detail.targetScope, targetScope)
  assert.deepEqual(detail.sourceScope, scope)
  assert.equal(detail.independent, undefined)
  assert.equal((await h.query({ range: 'project' }, 5)).total, 1)
  f.members.set(2, project)
  const retry = await f.restart(h)
  assert.deepEqual(await retry.dispatch({ ...pinned, targetScope: { id: project.id, pluginId: scope.pluginId } }), first)
  await assertRejectsCode(() => retry.dispatch(projectRequest), 'request_id_conflict')
  const report = await retry.report(first.workId, 'verified', {}, 5)
  assert.equal(report.recipientConversationId, 1)
  assert.equal(report.next, 'owner')
  assert.deepEqual(await retry.dispatch(pinned), { ...first, next: 'owner' })
  await retry.work('update', { operation: 'amend', workId: first.workId, expectedOwnerVersion: 0, expectedRevision: 1, text: 'More detail', requestId: 'amend' })
  assert.deepEqual(await retry.dispatch(pinned), { ...first, revision: 2 })
  assert.deepEqual(f.sent.map(d => d.id), [5, 1, 5])
})

dispatchTest('目标项目按本项目角色和工作区创建，先绑定再首发，独立请求分别创建', async ({ h, f }) => {
  const project = otherProject(f)
  f.options.before = async ({ id }) => {
    assert.equal(f.members.get(id)?.id, project.id)
    assert.equal(h.conversations.get(id)?.parentConversationId, undefined)
  }
  const [first, again] = await Promise.all([h.dispatch(projectRequest), h.dispatch(projectRequest)])
  assert.deepEqual(first, again)
  const peer = h.conversations.get(first.targetConversationId)!
  assert.deepEqual([peer.profileId, peer.nodeId, peer.cwd, peer.ownedBy], ['assistant', 'remote', '/other', 'human'])
  const forced = await h.dispatch({ ...projectRequest, requestId: 'forced', title: 'Separate review' })
  assert.notEqual(forced.targetConversationId, first.targetConversationId)
  assert.notEqual(forced.targetConversationId, 5)
  assert.equal(h.createdConversations.length, 2)
  assert.equal(f.sent.length, 2)
  const current = await h.dispatch({ ...projectRequest, requestId: 'explicit', targetConversationId: 5 })
  assert.equal(current.targetConversationId, 5)
})

dispatchTest('项目不可用、归属矛盾、不可执行或参数冲突均拒绝，不退回其他会话或环境', async ({ h, f }) => {
  const send = (patch: object = {}) => h.dispatch({ ...projectRequest, ...patch })
  await assertRejectsCode(() => send(), 'dispatch_scope_changed')
  const project = otherProject(f)
  await assertRejectsCode(() => send({ targetScope: { ...targetScope, pluginId: 'other' } }), 'dispatch_scope_changed')
  await assertRejectsCode(() => send({ targetConversationId: 2 }), 'dispatch_scope_changed')
  await assertRejectsCode(() => send({ targetScope: scope, targetConversationId: 1 }), 'validation_error')
  for (const patch of [
    { workspaceId: 'missing' }, { workspaceId: 'repo', targetConversationId: 5 },
    { cwd: '/repo' }, { nodeId: 'local' }, { profileId: 'reviewer' },
  ]) await assertRejectsCode(() => send(patch), 'validation_error')
  const scoped = (extra: object) => h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'dispatch', { ...projectRequest, ...extra },
    { conversationId: 1 }, { surface: 'http', authKind: 'process', callerPrincipal: 'acp' })
  await assertRejectsCode(() => scoped({ attachments: ['private'] }), 'conversation_scope_violation')
  await assertRejectsCode(() => scoped({ references: [{ provider: 'core:workspace', id: 'private', label: 'private' }] }), 'conversation_scope_violation')
  project.archived = true
  await assertRejectsCode(() => send(), 'scope_archived')
  project.archived = false
  project.defaultProfileId = 'missing'
  await assertRejectsCode(() => send(), 'not_found')
  project.defaultProfileId = 'assistant'
  project.workspaces[0]!.nodeId = 'offline'
  await assertRejectsCode(() => send(), 'node_offline')
  project.workspaces[0]!.nodeId = 'remote'
  h.profiles.get('assistant')!.restrictToCwd = true
  await assertRejectsCode(() => send(), 'path_outside_workspace')
  const pinned = () => send({ targetConversationId: 5 })
  await h.upsert(5, { tags: ['helmx:archived'] })
  await assertRejectsCode(pinned, 'conversation_archived')
  await h.upsert(5, { tags: [], nodeId: 'offline' })
  await assertRejectsCode(pinned, 'node_offline')
  await h.upsert(5, { nodeId: 'remote', pendingAskCount: 1 })
  await assertRejectsCode(pinned, 'ask_pending')
  await h.host.disable(scope.pluginId)
  await assertRejectsCode(() => send(), 'dispatch_scope_changed')
  assert.equal(h.createdConversations.length, 0)
  assert.equal(f.sent.length, 0)
})

dispatchTest('异步校验和重试都要求指定目标仍归属原项目', async ({ h, f }) => {
  otherProject(f)
  const pinned = { ...projectRequest, targetConversationId: 5 }
  f.options.onCanonicalRoot = () => { f.members.delete(5) }
  await assertRejectsCode(() => h.dispatch(pinned), 'dispatch_scope_changed')
  await assertRejectsCode(() => h.dispatch(pinned), 'dispatch_scope_changed')
  await assertRejectsCode(() => h.dispatch({ ...projectRequest, requestId: 'move', targetConversationId: 2 }), 'dispatch_scope_changed')
  assert.equal(f.sent.length, 0)
  assert.equal(h.createdConversations.length, 0)
})

dispatchTest('跨项目新建回执丢失，停用期间暂缓绑定，复启仅修复成员，显式重试使用预留目标', async ({ h, f }) => {
  const project = otherProject(f)
  let intent!: { key: string; value: unknown }
  h.hooks.createConversation = async init => {
    intent = f.kv.listParsed(COLLABORATION_PLUGIN_ID, 'work')[0]!
    h.conversations.set(7, peer(7, { tags: init.tags, profileId: init.profileId, cwd: init.cwd, ownedBy: 'human' }))
    throw new Error('lost creation receipt')
  }
  await assert.rejects(h.dispatch(projectRequest), /lost creation receipt/)
  // Simulate termination after host creation but before any catch/finally or KV acknowledgement.
  await h.host.dispose()
  f.kv.setParsed(COLLABORATION_PLUGIN_ID, 'work', intent.key, intent.value)
  const disabled = await f.boot(false)
  assert.equal(f.members.has(7), false)
  await assertRejectsCode(() => disabled.dispatch(projectRequest), 'dispatch_scope_changed')
  const resumed = await f.restart(disabled)
  assert.equal(f.members.get(7)?.id, project.id)
  assert.equal(f.sent.length, 0)
  assert.equal((await resumed.detail()).admission, 'failed')
  const result = await resumed.dispatch(projectRequest)
  assert.equal(result.targetConversationId, 7)
  assert.equal(resumed.createdConversations.length, 0)
  assert.deepEqual(f.sent.map(d => d.id), [7])
  await resumed.host.disable(scope.pluginId)
  assert.equal((await resumed.report(result.workId, 'ready', {}, 7)).delivery, 'pending')
  await resumed.host.enable(scope.pluginId)
  await f.drain()
  assert.deepEqual(f.sent.map(d => d.id), [7, 1])
})

dispatchTest('已绑定的新目标迁出后重启不抢回，失败请求不能重定向或重建', async ({ h, f }) => {
  otherProject(f)
  f.options.before = async () => { throw new Error('admission failed') }
  await assert.rejects(h.dispatch(projectRequest), /admission failed/)
  const id = (await h.detail()).targetConversationId
  f.members.delete(id)
  const resumed = await f.restart(h)
  await assertRejectsCode(() => resumed.dispatch(projectRequest), 'dispatch_scope_changed')
  assert.equal(f.members.has(id), false)
  assert.equal(resumed.createdConversations.length, 0)
  assert.equal(f.sent.length, 0)
})

dispatchTest('独立会话声明来源归属后在提交和重试时都拒绝已加入项目的收件人', async ({ h, f }) => {
  f.members.delete(1)
  const input = { ...request, expectedScope: null }
  await assertRejectsCode(() => h.dispatch(input), 'dispatch_scope_changed')
  f.members.delete(2)
  f.options.before = async () => { f.members.set(2, f.group) }
  await assertRejectsCode(() => h.dispatch(input), 'dispatch_scope_changed')
  assert.equal(f.sent.length, 0)
  f.members.delete(2)
  f.options.before = async () => {}
  await h.dispatch(input)
  f.members.set(2, f.group)
  await assertRejectsCode(() => h.dispatch(input), 'dispatch_scope_changed')
  const workId = f.sent[0]!.opts.meta!.workId as string
  await assertRejectsCode(() => h.report(workId, 'moved'), 'dispatch_scope_changed')
  await assertRejectsCode(() => h.work('update', { workId, operation: 'stop_waiting', expectedRevision: 1, expectedOwnerVersion: 0, requestId: 'moved' }), 'work_conflict')
  assert.deepEqual((await h.detail(workId)).operations, [])
  assert.equal(f.sent.length, 1)
})

dispatchTest('跨项目委托已有会话时，进程和用户共用来源校验、附件、引用及幂等键', async ({ h, f }) => {
  otherProject(f)
  const files = [{ name: 'selected.txt', mimeType: 'text/plain', bytes: new TextEncoder().encode('selected') }]
  const input = { ...projectRequest, expectedScope: scope }
  const send = (patch: object, authKind: 'user' | 'process' = 'user') => h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'dispatch',
    { ...input, ...patch }, { conversationId: 1, files }, { surface: 'http', authKind }) as Promise<DispatchReceipt>
  const config = { profileId: 'reviewer', nodeId: 'remote', cwd: '/other/selected', model: 'faux/base' }
  await assertRejectsCode(() => send(config, 'process'), 'validation_error')
  await assertRejectsCode(() => send(config), 'validation_error')
  const references = [{ provider: 'core:workspace', id: 'selected', label: 'selected' }]
  const upload = await h.backend.createArtifact!(1, { name: 'brief.txt', bytes: new TextEncoder().encode('brief') })
  const pinned = { targetConversationId: 5, requestId: 'pinned', references, attachments: [upload.id] }
  await assertRejectsCode(() => send({ ...pinned, expectedScope: null }, 'process'), 'dispatch_scope_changed')
  await assertRejectsCode(() => h.dispatch({ ...projectRequest, ...pinned }), 'validation_error')
  await assertRejectsCode(() => h.dispatch({ ...input, ...pinned, sourceConversationId: 3 }), 'not_found')
  assert.equal(f.sent.length, 0)
  await assertRejectsCode(() => h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'dispatch', { ...input, ...pinned },
    { conversationId: 1 }, { surface: 'http', authKind: 'process', callerPrincipal: 'acp' }), 'forbidden')
  for (const patch of [config, { model: config.model }, { nextTurnThinkingLevel: 'high' }]) {
    await assertRejectsCode(() => send({ ...pinned, ...patch }), 'validation_error')
  }
  const before = structuredClone(h.conversations.get(5))
  const existing = await send(pinned, 'process')
  assert.deepEqual(await send(pinned), existing)
  assert.equal(existing.targetConversationId, 5)
  assert.deepEqual(h.conversations.get(5), before)
  assert.equal(f.sent.length, 1)
  assert.deepEqual(f.sent[0]?.opts.references, references)
  assert.equal(f.sent[0]?.opts.attachments?.length, 2)
  assert.deepEqual(h.createdArtifacts.filter(a => a.conversationId === 5).map(a => a.text), ['brief', 'selected'])
  assert.equal(h.createdConversations.length, 0)
})

dispatchTest('跨项目新会话支持模型、进程和用户从明确指定的来源复制附件', async ({ h, f }) => {
  otherProject(f)
  const upload = await h.backend.createArtifact!(1, { name: 'brief.txt', bytes: new TextEncoder().encode('brief') })
  const input = { ...projectRequest, attachments: [upload.id], expectedScope: scope }
  const files = [{ name: 'selected.txt', mimeType: 'text/plain', bytes: new TextEncoder().encode('selected') }]
  const model = await h.host.executeTool('collaboration_dispatch', { ...input, sourceConversationId: 1, requestId: 'model' }, { conversationId: 3, callId: 'model' }) as DispatchReceipt
  assert.equal(model.sourceConversationId, 1)
  assert.equal(model.dispatchedByConversationId, 3)
  assert.match(f.sent[0]!.text, /from #3 on behalf of #1/)
  assert.equal(f.sent[0]?.opts.attachments?.length, 1)
  const context = { conversationId: 1, files }
  const process = await h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'dispatch', input, context, { surface: 'http', authKind: 'process' })
  const human = await h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'dispatch', input, context, { surface: 'http', authKind: 'user' }) as DispatchReceipt
  assert.deepEqual(process, human)
  const copies = h.createdArtifacts.filter(a => a.conversationId === human.targetConversationId)
  assert.deepEqual(copies.map(a => a.text), ['brief', 'selected'])
  assert.deepEqual(f.sent[1]?.opts.attachments, copies.map(a => a.artifact.id))
})

dispatchTest('锁内复核项目配置，重试不绕过角色变更或把已使用会话当成新会话', async ({ h, f }) => {
  const project = otherProject(f)
  f.options.onCanonicalRoot = () => { project.defaultProfileId = 'reviewer' }
  await assertRejectsCode(() => h.dispatch(projectRequest), 'dispatch_scope_changed')
  assert.equal(h.createdConversations.length, 0)
  f.options.onCanonicalRoot = () => {}
  f.options.before = async () => { throw new Error('not admitted') }
  await assert.rejects(h.dispatch(projectRequest), /not admitted/)
  const target = (await h.detail()).targetConversationId
  f.options.before = async () => {}
  project.defaultProfileId = 'assistant'
  await assertRejectsCode(() => h.dispatch(projectRequest), 'dispatch_scope_changed')
  project.defaultProfileId = 'reviewer'
  await h.upsert(target, { completionSeq: 1 })
  await assertRejectsCode(() => h.dispatch(projectRequest), 'dispatch_target_changed')
  assert.equal(h.createdConversations.length, 1)
  assert.equal(f.sent.length, 0)
})

dispatchTest('项目内新建委托直接回报发起人', async ({ h, f }) => {
  const item = await h.dispatch({ ...projectRequest, targetScope: scope })
  assert.deepEqual(item.scope, scope)
  assert.equal(f.members.get(item.targetConversationId)?.id, scope.id)
  assert.equal((await h.detail()).ownerConversationId, 1)
  const report = await h.report(item.workId, '已验证', {}, item.targetConversationId)
  assert.equal(report.recipientConversationId, 1)
})

dispatchTest('跨项目结果待投递时目标迁出，重启后仅留存，不向发起方泄漏或计入最近结果', async ({ h, f }) => {
  otherProject(f)
  const pinned = { ...projectRequest, targetConversationId: 5 }
  const { workId } = await h.dispatch(pinned)
  await h.upsert(1, { status: 'working' })
  assert.equal((await h.report(workId, '已验证', {}, 5)).delivery, 'pending')
  await h.host.dispose()
  f.members.set(5, f.group)
  h.conversations.get(1)!.status = 'idle'
  const resumed = await f.boot()
  assert.equal((await resumed.detail(workId)).reports[0]?.delivery, 'stored')
  assert.equal((await resumed.list({ orderBy: 'resultAt', workId })).total, 0)
  await assertRejectsCode(() => resumed.dispatch(pinned), 'dispatch_scope_changed')
  assert.deepEqual(f.sent.map(d => d.id), [5])
})

dispatchTest('所有明确选择的引用补入审批来源，目标输入不携带父工作的其他引用', async ({ f, h }) => {
  const selected = { provider: 'builtin:workflow', id: 'release', label: 'Release' }
  const inherited = { provider: 'builtin:workflow', id: 'parent', label: 'Parent' }
  const dispatch = (conversationId: number, input: object, authKind: 'user' | 'process') =>
    h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'dispatch', { text: 'review', ...input }, { conversationId },
      { surface: 'http', authKind }) as Promise<DispatchReceipt>
  const parent = await dispatch(1, { requestId: 'parent', references: [inherited] }, 'user')
  const input = { parentWorkId: parent.workId, references: [selected] }
  const human = await dispatch(parent.targetConversationId, { ...input, requestId: 'human' }, 'user')
  const process = await dispatch(parent.targetConversationId, { ...input, requestId: 'process' }, 'process')
  const resumed = await f.restart(h)
  const binding = resumed.host.consumeCapability<WorkBindingCapability>(WORK_BINDING_CAPABILITY_ID)[0]!.impl
  assert.deepEqual(f.sent.map(d => d.opts.references), [[inherited], [selected], [selected]])
  assert.deepEqual(binding.resolve(human.targetConversationId, human.workId)?.references, [inherited, selected])
  assert.deepEqual(binding.resolve(process.targetConversationId, process.workId)?.references, [inherited, selected])
})

dispatchTest('目标删除后原请求不能重派或新建会话，去重记录随来源删除回收', async ({ h, f }) => {
  otherProject(f)
  const first = await h.dispatch(projectRequest)
  const fresh = { ...projectRequest, requestId: 'fresh' }
  const second = await h.dispatch(fresh)
  await h.remove(first.targetConversationId)
  await assertRejectsCode(() => h.dispatch(projectRequest), 'dispatch_closed', 409)
  await h.host.dispose()
  h.conversations.delete(second.targetConversationId)
  const resumed = await f.boot()
  assert.equal((await resumed.list()).total, 2)
  for (const item of (await resumed.query()).items) {
    assert.equal(item.phase, 'blocked')
    assert.match(item.summary, /中断/)
    const command = { workId: item.workId, expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'cancel' }
    await assertRejectsCode(() => resumed.work('update', { ...command, operation: 'amend', text: 'retry' }), 'work_conflict')
    await resumed.work('update', { ...command, operation: 'cancel' })
  }
  assert.equal((await resumed.query({ phase: 'cancelled' })).total, 2)
  for (const input of [projectRequest, fresh]) await assertRejectsCode(() => resumed.dispatch(input), 'dispatch_closed', 409)
  assert.equal(resumed.createdConversations.length, 0)
  assert.deepEqual(f.sent.map(d => d.id), [first.targetConversationId, second.targetConversationId])
  const other = await resumed.dispatch(projectRequest, 3)
  await resumed.remove(other.targetConversationId)
  const cancel = { workId: other.workId, operation: 'cancel', expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'cancel' }
  await resumed.work('update', cancel, 3)
  await resumed.remove(1)
  assert.equal((await resumed.list()).total, 1)
  assert.equal((await resumed.work('update', cancel, 3)).phase, 'cancelled')
  await resumed.host.dispose()
  resumed.conversations.delete(3)
  const empty = await f.boot()
  assert.equal((await empty.list()).total, 0)
  for (const ns of ['work', 'work-commands']) assert.deepEqual(f.kv.listParsed(COLLABORATION_PLUGIN_ID, ns), [])
})

dispatchTest('项目各会话都能查项目工作，个人助手得到全局计数，查看不改变负责人', async ({ h }) => {
  await h.upsert(3, { ownedBy: 'human', hasGroupMembership: true })
  await h.upsert(5, { ownedBy: 'human' })
  const { workId } = await h.dispatch()
  assert.match(h.coordination.instruction(3)!, /1 in project view/)
  assert.match(h.coordination.instruction(5)!, /1 in global view/)
  assert.equal((await h.query({ range: 'project' }, 3)).items[0]?.workId, workId)
  assert.equal((await h.query({ range: 'global' }, 5)).items[0]?.ownerConversationId, 1)
  await h.upsert(5, { profileId: 'reviewer' })
  assert.equal(h.coordination.instruction(5), undefined)
})

dispatchTest('跨会话交接校验项目和双重预期，受限令牌不能交接，竞争请求只能有一个成功', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  const input = { workId, operation: 'takeover', expectedRevision: 1, conversationId: 3, requestId: 'own' }
  const transfer = (params: object, authKind: 'user' | 'process' = 'user') =>
    h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'work_update', params, {}, { surface: 'http', authKind })
  await assertRejectsCode(() => transfer(input), 'validation_error')
  const command = { ...input, expectedOwnerConversationId: 1, expectedOwnerVersion: 0, expectedOwnerScope: scope }
  await assertRejectsCode(() => h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'work_update', command, { conversationId: 3 },
    { surface: 'http', authKind: 'process', callerPrincipal: 'acp' }), 'forbidden', 403)
  await assertRejectsCode(() => transfer({ ...command, expectedRevision: 2 }), 'work_revision_conflict')
  await assertRejectsCode(() => h.takeover(workId, 3, null), 'work_owner_conflict')
  await assertRejectsCode(() => h.takeover(workId, 4, 1), 'conversation_scope_violation')
  const project = otherProject(f)
  project.archived = true
  await assertRejectsCode(() => h.takeover(workId, 5, 1), 'conversation_scope_violation')
  await h.upsert(3, { tags: ['helmx:archived'] })
  await assertRejectsCode(() => transfer(command), 'conversation_scope_violation')
  await h.upsert(3, { tags: [] })
  const remote = h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'work_update', command, { conversationId: 5 }, { surface: 'run_action' })
  const [winner, loser] = await Promise.allSettled([remote, h.takeover(workId, 2, 1)])
  assert.equal(winner.status, 'fulfilled')
  assert.ok(loser.status === 'rejected' && loser.reason.code === 'work_owner_conflict')
  assert.deepEqual(await transfer(command, 'process'), winner.value)
  const next = await f.restart(h)
  assert.equal((await next.detail()).changes?.[0]?.actor, 5)
  const replay = await next.takeover(workId, 3, 1, 'own')
  assert.equal(replay.ownerConversationId, 3)
  assert.equal(replay.revision, 1)
  assert.ok(next.coordination.pending(3))
  await assertRejectsCode(() => next.takeover(workId, 3, null, 'own'), 'request_id_conflict')
  const report = await next.report(workId, 'verified')
  assert.deepEqual(f.sent.map(d => d.id), [2, 3])
  await assertRejectsCode(() => next.accept(workId, report.reportId, 1), 'conversation_scope_violation')
  assert.equal((await next.accept(workId, report.reportId, 3)).phase, 'completed')
  assert.equal((await next.detail()).changes?.filter(c => c.operation === 'takeover').length, 1)
  await assertRejectsCode(() => next.takeover(workId, 1, 3, 'closed', 1), 'work_conflict')
})

dispatchTest('交接后原发起人可以迁出或删除，后续回报、控制和验收只归现任负责人', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  const first = await h.report(workId, 'question', { kind: 'blocked' })
  assert.equal(first.recipientConversationId, 1)
  await h.takeover(workId, 3, 1)
  assert.equal(h.coordination.pending(1), false)
  f.members.set(1, otherProject(f))
  const next = await f.restart(h)
  assert.equal((await next.query({}, 3)).items[0]?.ownerConversationId, 3)
  await assertRejectsCode(() => next.work('update', { workId, operation: 'cancel', expectedOwnerVersion: 1, expectedRevision: 1, requestId: 'cancel' }), 'conversation_scope_violation')
  await next.remove(1)
  const report = await next.report(workId, 'done')
  assert.equal(report.recipientConversationId, 3)
  const results = await next.list({ scope, orderBy: 'resultAt' })
  assert.equal(results.total, 1)
  assert.equal(results.items[0]?.sourceConversationId, 1)
  assert.deepEqual(f.sent.map(d => d.id), [2, 1, 3])
  assert.equal((await next.accept(workId, report.reportId, 3)).phase, 'completed')
})

dispatchTest('接管拒绝确认后迁移的目标和责任人往返后迟到的确认，重启不丢责任版本', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  const stale = { operation: 'takeover', workId, requestId: 'stale', conversationId: 5, expectedOwnerScope: null,
    expectedOwnerVersion: 0, expectedOwnerConversationId: 1, expectedRevision: 1 }
  const transfer = () => h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'work_update', stale, {}, { surface: 'http', authKind: 'user' })
  otherProject(f)
  await assertRejectsCode(transfer, 'work_owner_conflict')
  f.members.delete(5)
  const first = await h.takeover(workId, 3, 1)
  assert.equal(first.ownerVersion, 1)
  assert.deepEqual(first.ownerScope, scope)
  const restored = await h.takeover(workId, 1, 3, 'return', 1)
  assert.equal(restored.ownerVersion, 2)
  assert.equal(restored.revision, 1)
  await assertRejectsCode(transfer, 'work_owner_conflict')
  const next = await f.restart(h)
  assert.equal((await next.detail()).ownerVersion, 2)
  await assertRejectsCode(() => next.takeover(workId, 5, 1), 'work_owner_conflict')
  const assigned = await next.takeover(workId, 5, 1, 'current', 2)
  assert.equal(assigned.ownerScope, undefined)
  assert.equal(assigned.ownerVersion, 3)
  await next.report(workId, 'finished')
  assert.equal((await next.list({ orderBy: 'resultAt' })).items[0]?.ownerConversationId, 5)
})

dispatchTest('交接明确选择其他项目或独立会话，接手方迁出后不再投递也不继承其权限', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  otherProject(f)
  await h.takeover(workId, 5, 1)
  assert.equal((await h.query({ scope: targetScope })).total, 1)
  assert.equal((await h.report(workId, 'first', { kind: 'blocked' })).recipientConversationId, 5)
  f.members.delete(5)
  const next = await f.restart(h)
  const report = await next.report(workId, 'verified')
  assert.equal(report.delivery, 'pending')
  assert.equal(report.next, 'user')
  await assertRejectsCode(() => next.accept(workId, report.reportId, 5), 'conversation_scope_violation')
  const current = await next.takeover(workId, 5, null, 'independent', 1)
  assert.equal(current.ownerConversationId, 5)
  assert.equal((await next.accept(workId, report.reportId, 5)).phase, 'completed')
  assert.deepEqual(f.sent.map(d => d.id), [2, 5, 5])
})

dispatchTest('交接后负责人归档或删除均等待接管，原发起人不会自动接收，未尝试的回报只唤醒新负责人一次', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  await h.takeover(workId, 3, 1)
  const before = h.revision()
  await h.upsert(3, { tags: ['helmx:archived'] })
  assert.ok(h.revision() > before)
  assert.equal((await h.query()).items[0]?.ownerConversationId, undefined)
  const report = await h.report(workId, 'done')
  assert.equal(report.delivery, 'pending')
  assert.equal(report.next, 'user')
  await h.remove(3)
  const next = await f.restart(h)
  const item = (await next.query()).items[0]!
  assert.equal(item.ownerConversationId, undefined)
  assert.equal(item.phase, 'review')
  await assertRejectsCode(() => next.takeover(workId, 1, 3), 'work_owner_conflict')
  await next.takeover(workId, 1, null, 'restore', 1)
  await next.accept(workId, report.reportId)
  await f.restart(next)
  assert.deepEqual(f.sent.map(d => d.id), [2, 1])
})

dispatchTest('交接先核实上次投递，未受理的回报转交新负责人，已受理的只补记原收件人', async ({ h, f }) => {
  const first = await h.dispatch()
  const second = await h.dispatch({ ...request, requestId: 'second' })
  f.options.before = async () => { throw new Error('lost before admission') }
  assert.equal((await h.report(first.workId, 'first')).delivery, 'pending')
  f.options.before = async () => {}
  f.options.after = async () => { throw new Error('lost after admission') }
  assert.equal((await h.report(second.workId, 'second')).delivery, 'pending')
  f.options.after = async () => {}
  for (const item of [first, second]) {
    const changed = await h.takeover(item.workId, 3, 1)
    assert.equal(changed.delivery, 'delivered')
    assert.equal(changed.ownerConversationId, 3)
  }
  const next = await f.restart(h)
  assert.equal((await next.report(first.workId, 'first')).recipientConversationId, 3)
  assert.equal((await next.report(second.workId, 'second')).recipientConversationId, 1)
  assert.deepEqual(f.sent.map(d => d.id), [2, 2, 1, 3])
})

dispatchTest('回报可能已送达但接收会话被删除时，保留未核验诊断，接管后不能重复唤醒', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  f.options.after = async () => { f.options.failLookup = true; throw new Error('lost') }
  assert.equal((await h.report(workId, 'done')).delivery, 'pending')
  await h.remove(1)
  f.options.failLookup = false
  const next = await f.restart(h)
  assert.equal((await next.takeover(workId, 3, null)).phase, 'review')
  const report = await next.report(workId, 'done')
  assert.equal(report.delivery, 'stored')
  assert.match(report.error!, /could not be verified/)
  assert.deepEqual(f.sent.map(d => d.id), [2, 1])
})

dispatchTest('交接后原发起人和现任负责人均不能作为回派目标，接管不改变委托血缘', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  await h.takeover(workId, 3, 1)
  const back = (targetConversationId: number) => h.dispatch({ ...request, targetConversationId }, 2)
  for (const id of [1, 3]) await assertRejectsCode(() => back(id), 'work_cycle', 409)
  await h.takeover(workId, 2, 3, 'second', 1)
  await assertRejectsCode(() => back(1), 'work_cycle', 409)
  const local = await h.work('create', { title: 'middle', text: 'middle', requestId: 'local', parentWorkId: workId }, 2)
  const child = await h.dispatch({ ...request, targetConversationId: 3, parentWorkId: local.workId }, 2)
  await h.remove(2)
  const resumed = await f.restart(h)
  await assertRejectsCode(() => resumed.dispatch({ ...request, targetConversationId: 1, parentWorkId: child.workId }, 3), 'work_cycle', 409)
  assert.deepEqual(f.sent.map(d => d.id), [2, 3])
})

dispatchTest('停用期间迁出的暂停和待验收子工作在目录恢复后关闭，父工作可以验收', async ({ h, f }) => {
  const { workId } = await h.work('create', { title: 'root', text: 'root', requestId: 'root' })
  const paused = await h.dispatch({ ...request, parentWorkId: workId })
  const review = await h.dispatch({ ...request, targetConversationId: 3, requestId: 'review', parentWorkId: workId })
  await h.work('update', { workId: paused.workId, expectedOwnerVersion: 0, expectedRevision: 1, operation: 'pause', requestId: 'pause' })
  await h.report(review.workId, 'verified', {}, 3)
  const result = await h.report(workId, 'root result', {}, 1)
  await assertRejectsCode(() => h.accept(workId, result.reportId), 'work_conflict')
  await h.host.dispose()
  f.members.delete(2)
  f.members.delete(3)
  const unavailable = await f.boot(false)
  const states = async (host: DispatchHost) => (await host.list()).items.filter(t => t.parentWorkId === workId).map(t => t.phase).sort()
  assert.deepEqual(await states(unavailable), ['blocked', 'paused'])
  const resumed = await f.restart(unavailable)
  assert.deepEqual(await states(resumed), ['cancelled', 'cancelled'])
  assert.equal((await resumed.accept(workId, result.reportId)).phase, 'completed')
  assert.equal(f.tracking.get(2), undefined)
  assert.equal(f.tracking.get(3), undefined)
  assert.deepEqual(f.sent.map(d => d.id), [2, 3, 1])
})

dispatchTest('迁出时外部操作结果仍不确定，保留未完成状态和父依赖', async ({ h, f }) => {
  const { workId } = await h.work('create', { title: 'root', text: 'root', requestId: 'root' })
  const child = await h.dispatch({ ...request, parentWorkId: workId })
  const result = await h.report(workId, 'root result', {}, 1)
  await h.host.dispose()
  const pluginId = 'test:outbox', actionId = 'send', askId = 'approval'
  f.kv.setParsed(COLLABORATION_PLUGIN_ID, 'dispatch-effects', `${child.workId}:${askId}`, {
    pluginId, actionId, askId, workId: child.workId, revision: 1, status: 'uncertain', target: 'recipient',
    requestId: 'effect', fingerprint: 'original',
  })
  f.members.delete(2)
  const resumed = await f.boot()
  assert.equal((await resumed.detail(child.workId)).phase, 'uncertain')
  await assertRejectsCode(() => resumed.accept(workId, result.reportId), 'work_conflict')
  await resumed.host.register({
    id: pluginId, definePlugin(ctx) {
      ctx.action({ id: actionId, description: 'Send', inputSchema: s.object({}), outputSchema: s.object({}),
        handler() { assert.fail('Must only check the receipt') } })
      ctx.provide<WorkEffectProvider>(WORK_EFFECT_CAPABILITY_ID, {
        actionId, target: () => 'recipient', async execute() { assert.fail('Must not send again') },
        async lookup(id) { return { askId: id, receiptId: 'confirmed' } },
      })
    },
  })
  await resumed.host.invokeAction(COLLABORATION_PLUGIN_ID, 'work_effect_check', { workId: child.workId, askId }, { conversationId: 2 })
  await f.drain()
  assert.equal((await resumed.accept(workId, result.reportId)).phase, 'completed')
})

dispatchTest('输入钩子期间归档或迁出，提交前拦截新委托、汇报和修订唤醒', async ({ h, f }) => {
  otherProject(f)
  f.options.before = async () => { f.members.delete(5) }
  await assertRejectsCode(() => h.dispatch({ ...projectRequest, targetConversationId: 5 }), 'dispatch_scope_changed')
  assert.equal(f.sent.length, 0)
  f.options.before = async () => {}
  const { workId } = await h.dispatch()
  f.options.before = async () => { h.conversations.get(1)!.tags = ['helmx:archived'] }
  assert.equal((await h.report(workId, 'verified')).delivery, 'pending')
  assert.deepEqual(f.sent.map(d => d.id), [2])
  f.options.before = async () => {}
  await h.upsert(1, { tags: [] })
  await f.drain()
  assert.deepEqual(f.sent.map(d => d.id), [2, 1])
  f.options.before = async () => { f.members.delete(2) }
  const update = await h.work('update', { workId, operation: 'amend', text: 'one more', expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'amend' }, 1)
  assert.equal(update.phase, 'blocked')
  assert.deepEqual(f.sent.map(d => d.id), [2, 1])
})

dispatchTest('执行方删除后禁止暂停已有成果，包括从父工作级联暂停，成果仍可验收', async ({ h, f }) => {
  const parent = await h.work('create', { title: 'root', text: 'root', requestId: 'root' })
  const { workId } = await h.dispatch({ ...request, parentWorkId: parent.workId })
  const report = await h.report(workId, 'verified')
  await h.remove(2)
  for (const id of [workId, parent.workId]) {
    await assertRejectsCode(() => h.work('update', { workId: id, expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'pause', operation: 'pause' }), 'work_conflict')
  }
  const next = await f.restart(h)
  assert.equal((await next.accept(workId, report.reportId)).phase, 'completed')
  assert.equal((await next.query()).items[0]?.phase, 'active')
})

dispatchTest('暂停核实期间执行方被删除，重启仍可验收原版成果', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  const report = await h.report(workId, 'verified')
  await h.host.register({
    id: 'test:activity', definePlugin(ctx) {
      ctx.provide(CONVERSATION_ACTIVITY_CAPABILITY_ID, {
        activityDocs: [],
        active: () => [], async abortWork() { h.conversations.delete(2) },
      })
    },
  })
  await assertRejectsCode(() => h.work('update', { workId, expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'pause', operation: 'pause' }), 'work_conflict')
  const next = await f.restart(h)
  assert.equal((await next.accept(workId, report.reportId)).phase, 'completed')
})

dispatchTest('无主的失败委托可接管并取消，交接不能触发原请求重派', async ({ h, f }) => {
  f.options.before = async () => { throw new Error('not admitted') }
  await assert.rejects(h.dispatch(), /not admitted/)
  f.options.before = async () => {}
  const { workId } = await h.detail()
  await h.upsert(1, { tags: ['helmx:archived'] })
  const next = await f.restart(h)
  assert.equal((await next.takeover(workId, 3, null)).phase, 'blocked')
  await next.upsert(1, { tags: [] })
  await assertRejectsCode(() => next.dispatch(), 'work_conflict')
  const command = { workId, expectedOwnerVersion: 1, expectedRevision: 1, requestId: 'stop' }
  await assertRejectsCode(() => next.work('update', { ...command, operation: 'pause' }, 3), 'work_conflict')
  assert.equal((await next.work('update', { ...command, operation: 'cancel' }, 3)).phase, 'cancelled')
  assert.deepEqual(f.sent, [])
})

dispatchTest('取消失败后负责人删除，接管保留停止意图且只允许重试取消', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  const command = { workId, expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'stop', operation: 'cancel' }
  f.options.failLookup = true
  await assert.rejects(h.work('update', command), /lookup failed/)
  f.options.failLookup = false
  await h.remove(1)
  const next = await f.restart(h)
  const stopped = await next.takeover(workId, 3, null)
  assert.equal(stopped.phase, 'uncertain')
  command.expectedOwnerVersion = stopped.ownerVersion
  assert.deepEqual(stopped.operations, ['takeover', 'cancel'])
  for (const operation of ['pause', 'resume', 'amend']) {
    await assertRejectsCode(() => next.work('update', { ...command, operation, text: 'retry' }, 3), 'work_conflict')
  }
  assert.equal((await next.work('update', command, 3)).phase, 'cancelled')
  assert.deepEqual(f.sent.map(d => d.id), [2])
})

dispatchTest('等待条件已满足但尚未投递时，用户可接管无主工作并取消，不误唤醒', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  const key = `2/${f.sent[0]!.opts.requestId}`
  f.submissions.set(key, { ...f.submissions.get(key)!, status: 'done' })
  await h.upsert(2, { status: 'working' })
  await h.work('wait', { workId, expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'wait', wait: { kind: 'at', at: 0 } }, 2)
  await f.drain()
  await h.remove(1)
  const next = await f.restart(h)
  assert.equal((await next.takeover(workId, 3, null)).ownerConversationId, 3)
  const cancel = { workId, expectedOwnerVersion: 1, expectedRevision: 1, operation: 'cancel', requestId: 'cancel' }
  assert.equal((await next.work('update', cancel, 3)).phase, 'cancelled')
  await next.upsert(2, { status: 'idle' })
  await f.restart(next)
  assert.deepEqual(f.sent.map(d => d.id), [2])
})

dispatchTest('未投递的修订在交接后仍携带原文，只唤醒执行方一次', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  await h.upsert(2, { pendingAskCount: 1 })
  const text = 'Review the original brief. '.repeat(30)
  await h.work('update', { workId, operation: 'amend', text, expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'edit' })
  await h.remove(1)
  await h.host.invokeAction(COLLABORATION_PLUGIN_ID, 'work_update', {
    workId, operation: 'takeover', conversationId: 3, expectedOwnerConversationId: null, expectedOwnerVersion: 0, expectedOwnerScope: scope, expectedRevision: 2, requestId: 'transfer',
  }, {}, { surface: 'http', authKind: 'user' })
  const next = await f.restart(h)
  await next.upsert(2, { pendingAskCount: 0 })
  await f.restart(next)
  const amendments = f.sent.filter(d => d.opts.meta.reason === 'amend')
  assert.equal(amendments.length, 1)
  assert.ok(amendments[0]!.text.includes(text.trim()))
})

dispatchTest('本地工作交接后只向责任会话回报，执行会话的后台完成通知保持静默', async ({ h, f }) => {
  const { workId } = await h.work('create', { title: 'local', text: 'local', requestId: 'local' }, 2)
  const binding = h.host.consumeCapability<WorkBindingCapability>(WORK_BINDING_CAPABILITY_ID)[0]!.impl
  assert.equal(binding.settlement(2, workId, 1), 'direct')
  await h.takeover(workId, 3, 2)
  assert.equal(binding.settlement(2, workId, 1), 'internal')
  await assertRejectsCode(() => h.work('update', {
    workId, operation: 'amend', text: 'changed', expectedOwnerVersion: 1, expectedRevision: 1, requestId: 'amend',
  }, 2), 'conversation_scope_violation')
  assert.equal((await h.report(workId, 'done')).recipientConversationId, 3)
  assert.deepEqual(f.sent.map(d => d.id), [3])
})

dispatchTest('工作交还原负责人后回报回到原会话，执行方不能修改要求', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  await h.takeover(workId, 3, 1)
  await h.takeover(workId, 1, 3, 'return', 1)
  const next = await f.restart(h)
  await assertRejectsCode(() => next.work('update', {
    workId, operation: 'amend', text: 'changed', expectedOwnerVersion: 2, expectedRevision: 1, requestId: 'amend',
  }, 2), 'conversation_scope_violation')
  assert.equal((await next.report(workId, 'done')).recipientConversationId, 1)
  assert.deepEqual(f.sent.map(d => d.id), [2, 1])
})

dispatchTest('批量回报受理后丢失响应，排队期间禁止交接，重启后逐件确认原收件人', async ({ h, f }) => {
  const first = await h.dispatch()
  const second = await h.dispatch({ ...request, requestId: 'second' })
  await h.upsert(1, { status: 'working' })
  await h.report(first.workId, 'one')
  await h.report(second.workId, 'two')
  f.options.after = async ({ id, opts }) => {
    const key = `${id}/${opts.requestId}`
    f.submissions.set(key, { ...f.submissions.get(key)!, status: 'queued' })
    throw new Error('lost batch response')
  }
  await h.upsert(1, { status: 'done' })
  const batch = f.sent[2]!.opts.requestId
  assert.match(batch, /^collaboration:batch:/)
  await assertRejectsCode(() => h.takeover(first.workId, 3, 1), 'work_conflict')
  for (const { workId } of (await h.list()).items) {
    const item = await h.detail(workId)
    assert.equal(item.reports[0]?.delivery, 'pending')
    assert.match(item.reports[0]!.error!, /lost batch response/)
  }
  f.options.after = async () => {}
  const key = `1/${batch}`
  f.submissions.set(key, { ...f.submissions.get(key)!, status: 'placed' })
  const next = await f.restart(h)
  await next.takeover(first.workId, 3, 1)
  for (const { workId } of (await next.list()).items) {
    const item = await next.detail(workId)
    assert.equal(item.reports[0]?.delivery, 'delivered')
    assert.equal(item.reports[0]?.recipientConversationId, 1)
    assert.equal(item.reports[0]?.error, undefined)
  }
  assert.deepEqual(f.sent.map(d => d.id), [2, 2, 1])
})

dispatchTest('批量提交前负责人归档，恢复后未受理的成员各用自己的请求键投递', async ({ h, f }) => {
  const first = await h.dispatch()
  const second = await h.dispatch({ ...request, requestId: 'second' })
  await h.upsert(1, { status: 'working' })
  const one = await h.report(first.workId, 'one')
  const two = await h.report(second.workId, 'two')
  f.options.before = async ({ opts }) => {
    if (opts.meta.renderer === 'collaboration:batch') h.conversations.get(1)!.tags = ['helmx:archived']
  }
  await h.upsert(1, { status: 'done' })
  assert.equal(f.sent.length, 2)
  assert.ok((await h.list()).items.every(item => item.delivery === 'pending'))
  await h.upsert(1, { tags: [] })
  assert.deepEqual(f.sent.slice(2).map(d => d.opts.requestId), [one, two].map(r => `collaboration:report:${r.reportId}`))
  await f.restart(h)
  assert.equal(f.sent.length, 4)
})

dispatchTest('新修订已完成时从新回执开始计时，旧定时器不提前触发或吞掉提醒', async ({ h, f, onTestFinished }) => {
  const { workId } = await h.dispatch()
  const { requestId, meta } = f.sent[0]!.opts
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  await h.host.runHook('turn_settled', {
    conversation: h.conversations.get(2)!, outcome: 'completed', settledAt: Date.now(),
    inputs: [{ id: requestId, origin: 'agent', text: request.text, meta, createdAt: Date.now() }],
  })
  await vi.advanceTimersByTimeAsync(10_000)
  f.options.after = async ({ id, opts }) => {
    const key = `${id}/${opts.requestId}`
    f.submissions.set(key, { ...f.submissions.get(key)!, status: 'done' })
  }
  await h.work('update', { workId, operation: 'amend', text: 'revised', expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'edit' })
  assert.equal((await h.detail()).turnEnded, true)
  await vi.advanceTimersByTimeAsync(21_000)
  await f.drain()
  assert.deepEqual(f.sent.map(d => d.opts.meta.reason), [undefined, 'amend'])
  await vi.advanceTimersByTimeAsync(10_000)
  await f.drain()
  assert.deepEqual(f.sent.map(d => d.opts.meta.reason), [undefined, 'amend', 'nudge'])
  assert.equal(f.sent[2]!.opts.meta.revision, 2)
  assert.equal((await h.detail()).phase, 'active')
})

dispatchTest('前一份阻塞回报排队时结果不越序，撤回后只投递结果，历史重放不再核验执行输入', async ({ f, h }) => {
  const { workId } = await h.dispatch()
  f.options.after = async ({ id, opts }) => {
    const key = `${id}/${opts.requestId}`
    f.submissions.set(key, { ...f.submissions.get(key)!, status: 'queued' })
  }
  const input = { requestId: 'blocked', kind: 'blocked', entryId: 10 }
  const blocker = await h.report(workId, 'waiting', input)
  assert.equal(blocker.delivery, 'pending')
  f.options.after = async () => {}
  assert.equal((await h.report(workId, 'done')).delivery, 'pending')
  assert.equal(f.sent.length, 2)
  const key = `1/${f.sent[1]!.opts.requestId}`
  f.submissions.set(key, { ...f.submissions.get(key)!, status: 'unanswered', unplaced: true })
  await h.upsert(1, { status: 'done' })
  const next = await f.restart(h)
  const reports = (await next.detail()).reports
  assert.deepEqual(reports.map(r => [r.kind, r.delivery, r.recipientConversationId]), [
    ['blocked', 'stored', undefined], ['result', 'delivered', 1],
  ])
  f.options.failLookup = true
  const replay = await next.report(workId, 'waiting', input)
  assert.equal(replay.reportId, blocker.reportId)
  assert.equal(replay.delivery, 'stored')
  await assertRejectsCode(() => next.report(workId, 'waiting', { ...input, revision: 2 }), 'request_id_conflict', 409)
  await assertRejectsCode(() => next.report(workId, 'waiting', { ...input, entryId: 23 }), 'request_id_conflict', 409)
  await assertRejectsCode(() => next.report(workId, 'waiting', { ...input, requestId: 'new', revision: 2 }), 'work_revision_conflict', 409)
  assert.deepEqual(f.sent.map(d => d.opts.meta.kind), [undefined, 'blocked', 'result'])
})

dispatchTest('前台派工在等待项目锁时遇到提供者停用，拒绝原操作且不切换为独立派工', async ({ f, h, onTestFinished }) => {
  const entered = deferred<void>(), release = deferred<void>()
  const occupied = f.store.exclusive(async () => { entered.resolve(); await release.promise })
  await entered.promise
  const queued = vi.spyOn(f.store, 'exclusive')
  onTestFinished(() => { queued.mockRestore() })
  const dispatching = h.dispatch()
  try {
    await waitFor(() => queued.mock.calls.length === 1)
    await h.host.disable(scope.pluginId)
  } finally { release.resolve() }
  await Promise.all([occupied, assertRejectsCode(() => dispatching, 'dispatch_scope_changed', 409)])
  assert.equal((await h.list()).total, 0)
  assert.equal(f.sent.length, 0)
  assert.equal((await h.dispatch()).scope, undefined)
  assert.equal(f.sent.length, 1)
})

dispatchTest('修订通知受阻不覆盖工作状态，自动恢复后保留诊断且只发送一次', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  await h.upsert(2, { status: 'working', runSubmissionId: 1, cwd: '/another' })
  const edit = { workId, expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'amend', operation: 'amend', text: '检查手机端' }
  const item = await h.work('update', edit)
  assert.equal(item.phase, 'active')
  assert.equal(item.next, 'owner')
  assert.equal(item.summary, edit.text)
  assert.match(item.notification?.error ?? '', /dispatch_target_changed/)
  const binding = h.host.consumeCapability<WorkBindingCapability>(WORK_BINDING_CAPABILITY_ID)[0]!.impl
  const original = f.sent[0]!.opts.requestId
  assert.equal(binding.resolve(2, undefined, [original, 'ordinary'])?.inputRevision, 1)
  assert.equal(binding.resolve(2, workId, [original, 'ordinary'], 'guidance')?.reviewRevision, undefined)
  assert.equal(binding.resolve(2, workId, ['ordinary'], 'guidance')?.reviewRevision, 2)
  assert.equal(h.coordination.projection()?.[0]?.submissionId, 1)
  await assertRejectsCode(() => h.report(workId, 'done', { revision: 2 }), 'dispatch_target_changed')
  assert.equal(f.sent.length, 1)
  const next = await f.restart(h)
  await next.upsert(2, { cwd: '/repo' })
  await next.upsert(2, { status: 'idle' })
  assert.equal(f.sent.length, 2)
  const current = next.host.consumeCapability<WorkBindingCapability>(WORK_BINDING_CAPABILITY_ID)[0]!.impl
  assert.equal(current.resolve(2, undefined, [original, f.sent[1]!.opts.requestId, 'ordinary'])?.inputRevision, 2)
  const recovered = await next.work('update', edit)
  assert.equal(recovered.notification, undefined)
  assert.equal(recovered.next, 'worker')
  const detail = await next.detail(workId)
  assert.equal(detail.notification, undefined)
  assert.equal(detail.deliveryIssues?.[0]?.attempts, 2)
  assert.equal(detail.deliveryIssues?.[0]?.outcome, 'delivered')
})

dispatchTest('执行方按当前版正式回报可确认失败的修订，旧版或无效证据不能确认，重启不再补发', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  f.options.before = async () => { throw new Error('transport unavailable') }
  await h.work('update', { workId, expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'amend', operation: 'amend', text: '新要求' })
  await h.report(workId, '旧版')
  await assertRejectsCode(() => h.report(workId, '新版', { revision: 2, evidence: [{ conversationId: 3, entryId: 10 }] }), 'work_conflict')
  assert.equal((await h.query()).items[0]?.notification?.reason, 'amend')
  f.options.before = async () => {}
  const r = await h.report(workId, '新版', { revision: 2 })
  const next = await f.restart(h)
  const row = await next.detail()
  assert.equal(row.notification, undefined)
  assert.equal(row.deliveryIssues?.[0]?.outcome, 'acknowledged')
  assert.equal(row.phase, 'review')
  assert.equal((await next.work('update', { workId, operation: 'accept', expectedOwnerVersion: 0, expectedRevision: 2, requestId: 'accept', reportId: r.reportId })).phase, 'completed')
  assert.deepEqual(f.sent.map(d => d.id), [2, 1])
})

dispatchTest('通知重试锁定参与人、版本和通知标识，投递后丢失响应只补认回执', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  f.options.after = async () => { throw new Error('lost response') }
  const updated = await h.work('update', { workId, expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'amend', operation: 'amend', text: '修订' })
  const input = { workId, expectedOwnerVersion: 0, expectedRevision: 2, notificationId: updated.notification!.id }
  await assertRejectsCode(() => h.work('retry_notification', input, 3), 'work_conflict')
  await assertRejectsCode(() => h.work('retry_notification', { ...input, expectedRevision: 1 }), 'work_revision_conflict')
  await assertRejectsCode(() => h.work('retry_notification', { ...input, notificationId: workId }), 'work_conflict')
  assert.equal((await h.work('retry_notification', input)).notification, undefined)
  await assertRejectsCode(() => h.work('retry_notification', input), 'work_conflict')
  assert.equal(f.sent.length, 2)
  f.options.after = async () => {}
  f.options.before = async () => { throw new Error('worker offline') }
  const report = await h.report(workId, '已核实', { revision: 2 })
  const row = (await h.query()).items[0]!
  assert.equal(row.phase, 'review')
  assert.equal(row.notification?.id, report.reportId)
  assert.ok(!row.operations.includes('accept'))
  f.options.before = async () => {}
  const retry = await h.work('retry_notification', { ...input, notificationId: report.reportId }, 2)
  assert.equal(retry.notification, undefined)
  assert.ok(retry.operations.includes('accept'))
  assert.deepEqual(f.sent.map(d => d.id), [2, 2, 1])
  assert.deepEqual((await h.detail()).deliveryIssues?.map(i => i.outcome), ['delivered', 'delivered'])
})

dispatchTest('待负责人排障、暂停与无人可处理的工作只有最后一项需要用户接管', async ({ h }) => {
  const { workId } = await h.dispatch()
  await h.report(workId, '构建失败', { kind: 'blocked' })
  assert.equal((await h.query()).items[0]?.requiresUser, undefined)
  await h.track(2, 'resolved')
  assert.equal((await h.activity({ conversationIds: [2] })).items[0]?.bucket, 'idle')
  assert.equal((await h.activity({ range: 'global' })).total, 0)
  await h.upsert(2, { status: 'working' })
  assert.equal((await h.activity({ range: 'global' })).items[0]?.bucket, 'running')
  await h.upsert(1, { tags: ['helmx:archived'] })
  assert.equal((await h.activity({ range: 'global' })).items[0]?.bucket, 'needs_attention')
  await h.upsert(2, { status: 'idle' })
  assert.equal(h.coordination.needsAttention(2, scope), true)
  assert.equal(h.coordination.projection()?.[0]?.executionFailed, undefined)
  assert.equal(h.coordination.projection()?.[0]?.requiresUser, true)
  await h.upsert(1, { tags: [] })
  await h.work('update', { workId, operation: 'pause', expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'pause' })
  assert.equal(h.coordination.needsAttention(2, scope), false)
  assert.equal(h.coordination.projection()?.[0]?.requiresUser, undefined)
})

dispatchTest('修订已入队但响应丢失时先等输入落入会话，再按原回执确认交付', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  f.options.after = async () => { throw new Error('response lost') }
  await h.work('update', { workId, expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'amend', operation: 'amend', text: '补充要求' })
  const key = `2/${f.sent[1]!.opts.requestId}`
  const receipt = f.submissions.get(key)!
  f.submissions.set(key, { ...receipt, status: 'queued' })
  const report = () => h.report(workId, '完成', { revision: 2 })
  await assertRejectsCode(report, 'work_conflict')
  f.submissions.set(key, receipt)
  f.options.after = async () => {}
  assert.equal((await report()).delivery, 'delivered')
  const task = await h.detail()
  assert.equal(task.submissionId, undefined)
  assert.equal(task.lastSubmissionId, receipt.id)
  assert.equal(task.deliveryIssues?.[0]?.outcome, 'delivered')
  assert.equal(f.sent.length, 3)
})

dispatchTest('已确认回报写入后中断，重启以回报为准清除修订异常，不重复投递', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  f.options.before = async () => { throw new Error('delivery failed') }
  await h.work('update', { workId, expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'edit', operation: 'amend', text: '补充要求' })
  const head = f.kv.getParsed(COLLABORATION_PLUGIN_ID, 'work', workId)
  await h.upsert(1, { status: 'working' })
  await h.report(workId, '确认交付', { revision: 2 })
  await h.host.dispose()
  f.kv.setParsed(COLLABORATION_PLUGIN_ID, 'work', workId, head)
  f.options.before = async () => {}
  const next = await f.boot()
  await next.upsert(1, { status: 'idle' })
  assert.deepEqual(f.sent.map(s => s.id), [2, 1])
  const row = await next.detail()
  assert.equal(row.notification, undefined)
  assert.equal(row.phase, 'review')
  assert.equal(row.reports[0]?.delivery, 'delivered')
  assert.equal(row.deliveryIssues?.[0]?.outcome, 'acknowledged')
})

for (const inspectQueue of [true, false]) dispatchTest(`排队通知撤回后终止投递，重启不再唤醒，先检查队列 ${inspectQueue}`, async ({ h, f }) => {
  const { workId } = await h.dispatch()
  f.options.after = async () => { throw new Error('response lost') }
  const work = await h.work('update', { workId, expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'edit', operation: 'amend', text: '修订' })
  const key = `2/${f.sent[1]!.opts.requestId}`
  const receipt = f.submissions.get(key)!
  if (inspectQueue) {
    f.submissions.set(key, { ...receipt, status: 'queued' })
    await h.work('retry_notification', { workId, expectedOwnerVersion: 0, expectedRevision: 2, notificationId: work.notification!.id })
    assert.equal((await h.detail()).deliveryIssues?.[0]?.outcome, 'queued')
  }
  f.submissions.set(key, { ...receipt, status: 'unanswered', unplaced: true })
  await h.upsert(2, { status: 'idle' })
  const next = await f.restart(h)
  const row = await next.detail()
  assert.equal(row.phase, 'cancelled')
  assert.equal(row.deliveryIssues?.[0]?.outcome, 'withdrawn')
  assert.equal(row.notification, undefined)
  assert.equal(f.sent.length, 2)
})

dispatchTest('另一个会话的排队委托不影响修订随目标恢复自动补投', async ({ h, f }) => {
  const { workId } = await h.dispatch()
  f.options.after = async d => {
    const key = `${d.id}/${d.opts.requestId}`
    f.submissions.set(key, { ...f.submissions.get(key)!, status: 'queued' })
  }
  await h.dispatch({ ...request, requestId: 'another', targetConversationId: 3 })
  f.options.after = async () => {}
  await h.upsert(2, { cwd: '/other' })
  await h.work('update', { workId, expectedOwnerVersion: 0, expectedRevision: 1, requestId: 'edit', operation: 'amend', text: '补充' })
  await h.upsert(2, { cwd: '/repo' })
  assert.deepEqual(f.sent.map(s => s.id), [2, 3, 2])
  assert.equal((await h.query({ workId })).items[0]?.notification, undefined)
})
