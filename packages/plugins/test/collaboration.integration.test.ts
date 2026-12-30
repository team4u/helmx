import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, type ConversationInput, type PluginDefinition, type PluginContextResolver } from '@helmx/protocol'
import { registerDiscussion, type DiscussionDestination } from '../src/collaboration/discussion.js'
import type { ConversationActivity } from '../src/collaboration/activity.js'
import { COLLABORATION_CAPABILITY_ID, COLLABORATION_PLUGIN_ID as work } from '../src/collaboration/contracts.js'
import { registerMessages } from '../src/collaboration/messages.js'
import type { MessagePage, MessageReceipt, RelationPage } from '../src/collaboration/message-contracts.js'
import type { HandoffCandidatePage } from '../src/collaboration/handoff-candidates.js'
import { PROJECTS_PLUGIN_ID as projects, createProjectsPlugin } from '../src/projects.js'
import type { Project } from '../src/projects/contracts.js'
import { DEFAULT_PROJECT_ID } from '../src/projects/navigation.js'
import { assertRejectsCode, deferred, fauxToolMsg, openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'

const personal = { pluginId: projects, id: DEFAULT_PROJECT_ID }
const messages: PluginDefinition = { id: work, definePlugin(ctx) {
  const coordination = registerMessages(ctx, () => {})
  ctx.provide(COLLABORATION_CAPABILITY_ID, coordination)
  registerDiscussion(ctx)
} }
async function fixture(t: TestContext) {
  const { kernel, faux } = await openMinimalRuntime([messages, createProjectsPlugin()], { t })
  const { conversations, plugins } = kernel
  const project = <T = Project>(action: string, input: object) => plugins.invokeAction(projects, action, input) as Promise<T>
  const call = <T = unknown>(action: string, input: object, conversationId?: number) => plugins.invokeAction(work, action, input, { conversationId }) as Promise<T>
  const { id: source } = await conversations.createConversation({ title: 'Source' })
  const { id: target } = await conversations.createConversation({ title: 'Target' })
  return { kernel, conversations, plugins, faux, source, target, project, call }
}

test('复用未命名会话时，消息标题和首条投递正文都不改变会话名', async t => {
  const { source, faux, conversations, call } = await fixture(t)
  const { id, title } = await conversations.createConversation({})
  assert.equal(title, '')
  faux.setResponses([fauxAssistantMessage('已收到')])
  const { messageId } = await call<MessageReceipt>('send', { targetConversationId: id, requestId: 'check', title: '检查构建', text: '核对最新的构建日志' }, source)
  await conversations.waitForIdle(id)
  assert.equal(conversations.getConversation(id).title, '')
  const record = (await call<MessagePage>('messages', { messageId }, source)).items[0]
  assert.equal(record?.title, '检查构建')
  assert.equal(record?.text, '核对最新的构建日志')
  const first = (await conversations.getConversationDetail(id)).entries.find(e => e.kind === 'helmx.input')
  assert.ok(first && record?.targetEntryId === first.id)
  const page = await conversations.getConversationDetail(id, { view: 'outline' })
  assert.equal(page.outline?.[0]?.question, '检查构建')
})

test('同一输入换请求号重复派给忙碌的会话，只排队一次且不等待对方完成', async t => {
  const { source, target, faux, conversations, call } = await fixture(t)
  const entered = deferred(), release = deferred()
  const delegate = (requestId: string) => fauxToolMsg('collaboration_send', {
    targetConversationId: target, title: '核对构建结果', text: '核对构建结果并附上日志', requestId,
  })
  faux.setResponses([
    async () => { entered.resolve(); await release.promise; return fauxAssistantMessage('原工作结束') },
    delegate('send'), delegate('send'), delegate('retry'), fauxAssistantMessage('已排队'), fauxAssistantMessage('已收到'),
  ])
  try {
    await conversations.submitInput(target, '原工作')
    await entered.promise
    await conversations.submitInput(source, '交给构建会话核对')
    await conversations.waitForIdle(source)
    const requests = await call<MessagePage>('messages', {}, source)
    assert.equal(requests.total, 1)
    assert.equal((await conversations.readQueuedInput(target, requests.items[0]!.submissionId!))?.mode, 'steer')
    assert.equal(conversations.getConversation(target).status, 'working')
    const rows = (await conversations.getConversationDetail(source)).entries.filter(e => e.kind === 'pi.tool-result')
    assert.deepEqual(rows.map(e => !!(e.model?.[0] as { isError?: boolean }).isError), [false, false, true])
    assert.match(JSON.stringify(rows[2]), /Already sent/)
  } finally { release.resolve() }
  await conversations.waitForIdle(target)
  assert.equal(conversations.getConversation(target).title, 'Target')
  const entries = (await conversations.getConversationDetail(target)).entries
  assert.equal(entries.filter(e => e.kind === 'helmx.input' && (e.data as ConversationInput).origin === 'agent').length, 1)
})

test('同轮消费原请求和插话后，关联仍能定位实际运行和待答问题', async t => {
  const { source, target, faux, conversations, call, kernel } = await fixture(t)
  const entered = deferred(), release = deferred(), consumed = deferred(), ask = deferred()
  await kernel.plugins.register({ id: 'test:steer', definePlugin(ctx) {
    ctx.action({ id: 'hold', description: 'hold', exposeAsTool: { name: 'test_hold' },
      inputSchema: { type: 'object', properties: {} }, outputSchema: { type: 'object', properties: {} },
      async handler() { entered.resolve(); await release.promise; return {} },
    })
  } })
  faux.setResponses([fauxToolMsg('test_hold', {}), async () => {
    consumed.resolve(); await ask.promise
    return fauxToolMsg('ask_user', { questions: [{ question: 'Choose a branch' }] })
  }, fauxAssistantMessage('Finished')])
  const read = async () => (await call<RelationPage>('relations', { conversationId: source, peerConversationId: target }, source)).requests
  try {
    const original = await call<MessageReceipt>('send', { targetConversationId: target, requestId: 'first', text: 'review' }, source)
    await entered.promise
    const more = await call<MessageReceipt>('send', { replyTo: original.messageId, intent: 'append', requestId: 'more', text: 'check mobile' }, source)
    assert.equal((await conversations.readQueuedInput(target, more.submissionId!))?.mode, 'steer')
    const later = await call<MessageReceipt>('send', { targetConversationId: target, requestId: 'later', text: 'more checks', whenBusy: 'followUp' }, source)
    assert.equal((await conversations.readQueuedInput(target, later.submissionId!))?.mode, 'followUp')
    await call('withdraw', { messageId: later.messageId }, source)
    release.resolve()
    await consumed.promise
    assert.deepEqual((await read())?.map(row => [row.rootMessageId, row.activity]), [[original.messageId, 'running']])
    ask.resolve()
    await waitFor(() => conversations.getConversation(target).pendingAskCount === 1)
    assert.deepEqual((await read())?.map(row => [row.activity, row.attentionConversationId]), [['needs_attention', target]])
  } finally {
    release.resolve(); ask.resolve()
    await conversations.abortConversation(target)
  }
})

test('run_action 复用动作工具的展示投影，保留原始动作结果并校验元数据', async t => {
  const { conversations, plugins, faux, source } = await fixture(t)
  await plugins.register({ id: 'test:line', definePlugin(ctx) {
    ctx.action<{ caption: string }, { model: string }>({
      id: 'resolve', description: 'Resolve the launch model', exposeAsTool: { name: 'test_resolve', formatOutput: () => 'alias output' },
      inputSchema: { type: 'object', properties: { caption: { type: 'string' } }, required: ['caption'] },
      outputSchema: { type: 'object', properties: { model: { type: 'string' } }, required: ['model'] },
      presentationMetaSchema: { type: 'object', properties: { label: { type: 'string' }, actual: { type: 'string' } }, required: ['label', 'actual'] },
      projectPresentationMeta: (input, output) => ({ label: input.caption || false, actual: output.model }),
      handler: () => ({ model: 'faux/faux-1' }),
    })
  } })
  const invoke = (caption: string) => fauxToolMsg('run_action', { actionId: 'test:line.resolve', input: { caption } })
  faux.setResponses([invoke('Inspect'), invoke(''), fauxAssistantMessage('Checked')])
  await conversations.submitInput(source, 'Check projection')
  await conversations.waitForIdle(source)
  const results = (await conversations.getConversationDetail(source)).entries.filter(entry => entry.kind === 'pi.tool-result')
    .map(entry => entry.model?.[0] as { details?: unknown; content: unknown; isError?: boolean })
  assert.deepEqual(results[0]?.details, { label: 'Inspect', actual: 'faux/faux-1' })
  assert.match(JSON.stringify(results[0]!.content), /faux\/faux-1/)
  assert.equal(results[1]?.isError, true)
  assert.equal(results[1]?.details, undefined)
})

test('委托首轮使用临时模型、目标会话附件和引用，轮次结束后恢复建会话配置', async t => {
  const turns: string[][] = []
  const reference = { provider: 'test:brief', kind: 'document', id: 'spec', label: 'Specification' }
  const { kernel: { conversations, plugins }, faux } = await openMinimalRuntime([messages, createProjectsPlugin(), {
    id: reference.provider, definePlugin(ctx) {
      ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
        async resolve() { return { content: 'Resolved specification' } },
      })
      ctx.hook.onBeforeTurn(({ conversation }) => { turns.push([conversation.model, conversation.thinkingLevel]) })
    },
  }], { t, fauxOptions: { models: [{ id: 'faux-1', reasoning: true }, { id: 'faux-2', reasoning: true }] } })
  const source = await conversations.createConversation({})
  const file = await conversations.createArtifact(source.id, { name: 'draft.txt', bytes: Buffer.from('instructions'), mimeType: 'text/plain' })
  let prompt = ''
  faux.setResponses([ctx => { prompt = JSON.stringify(ctx); return fauxAssistantMessage('Received.') }])
  const request = {
    text: 'Check the draft', requestId: 'draft', model: 'faux/faux-1', thinkingLevel: 'low',
    nextTurnModel: 'faux/faux-2', nextTurnThinkingLevel: 'high', references: [reference], attachments: [file.id],
  }
  const send = () => plugins.invokeAction(work, 'send', request, { conversationId: source.id }) as Promise<MessageReceipt>
  const result = await send()
  const id = result.targetConversationId
  await conversations.waitForIdle(id)
  await waitFor(() => !conversations.getConversation(id).runtimeModelOverride)
  assert.deepEqual(turns, [['faux/faux-2', 'high']])
  const target = conversations.getConversation(id)
  assert.deepEqual([target.model, target.thinkingLevel], ['faux/faux-1', 'low'])
  assert.match(prompt, /Resolved specification/)
  assert.deepEqual(await send(), result)
  const inputs = (await conversations.getConversationDetail(id)).entries.filter(e => e.kind === 'helmx.input')
  assert.equal(inputs.length, 1)
  const input = inputs[0]!.data as ConversationInput
  assert.equal(input.origin, 'agent')
  assert.equal(input.meta?.messageId, result.messageId)
  assert.deepEqual(input.references, [reference])
  const copy = await conversations.readAuthorizedArtifact(id, input.attachments![0]!.id)
  assert.notEqual(copy.metadata.id, file.id)
  assert.equal(copy.metadata.conversationId, id)
  const hits = await plugins.invokeAction(work, 'messages', { q: 'draft.txt' }, { conversationId: source.id }) as MessagePage
  assert.deepEqual(hits.items[0]?.attachments, [copy.metadata.id])
  assert.equal(new TextDecoder().decode(copy.bytes), 'instructions')
})

test('交接候选按置顶与更新时间分页，在完整候选范围内搜索并核实项目归属', async t => {
  const { source, target, project, conversations, call } = await fixture(t)
  const pinned = await conversations.createConversation({ title: 'Pinned owner' })
  await conversations.updateConversation(pinned.id, { pinned: true })
  const group = await project('create', { name: 'Release preparation' })
  const linked = await conversations.createConversation({ title: 'Remote reviewer', scope: { pluginId: projects, id: group.id } })
  const recent = await conversations.createConversation({ title: 'Newest owner' })
  const archived = await conversations.createConversation({ title: 'Ineligible', tags: ['helmx:archived'] })
  const automated = await conversations.createConversation({ title: 'Background owner', ownedBy: 'helmx' })
  const child = await conversations.createConversation({ title: 'Ineligible', ownedBy: 'human', parentConversationId: source })
  const archivedGroup = await project('create', { name: 'Archived group' })
  const archivedMember = await conversations.createConversation({ title: 'Ineligible', scope: { pluginId: projects, id: archivedGroup.id } })
  await project('archive', { projectId: archivedGroup.id })

  const page = (input: { q?: string; after?: HandoffCandidatePage['next'] } = {}) =>
    call<HandoffCandidatePage>('handoff_candidates', { currentOwnerId: source, limit: 1, ...input })
  const listed: HandoffCandidatePage['items'] = []
  for (let result = await page(); ; result = await page({ after: result.next })) {
    assert.ok(result.items.length <= 1)
    listed.push(...result.items)
    if (!result.next) break
    assert.ok(listed.length < 10)
  }
  const unpinned = [1, target, linked.id, recent.id, automated.id].map(id => conversations.getConversation(id))
    .sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)
  assert.deepEqual(listed.map(row => row.id), [pinned.id, ...unpinned.map(c => c.id)])
  const scope = { pluginId: projects, id: group.id }
  const match = { id: linked.id, title: linked.title, profileId: linked.profileId, scope, projectLabel: 'Release preparation' }
  assert.deepEqual((await page({ q: 'release preparation' })).items, [match])
  const verify = (candidateId: number) => call<HandoffCandidatePage>('handoff_candidates', { currentOwnerId: source, candidateId })
  assert.deepEqual((await verify(linked.id)).items, [match])
  assert.deepEqual((await verify(automated.id)).items.map(c => c.id), [automated.id])
  for (const id of [source, archived.id, child.id, archivedMember.id]) assert.deepEqual((await verify(id)).items, [])
  assert.deepEqual((await page({ q: `#${linked.id}` })).items.map(c => c.id), [linked.id])
  assert.deepEqual((await page({ q: 'ineligible' })).items, [])
  assert.ok(!listed.some(row => [archived.id, child.id, archivedMember.id, source].includes(row.id)))
  const moved = await project('create', { name: 'New project' })
  await project('move', { projectId: moved.id, fromProjectId: group.id, conversationId: linked.id })
  assert.deepEqual((await page({ q: 'Remote reviewer' })).items[0]?.scope, { pluginId: projects, id: moved.id })
  assert.deepEqual((await page({ q: 'release preparation' })).items, [])
  assert.deepEqual((await page({ q: 'Pinned owner' })).items[0]?.scope, personal)
})

test('交接候选续页在未读会话越过游标或项目目录变更后从首屏重读', async t => {
  const { source, target, project, conversations, call, faux } = await fixture(t)
  const group = await project('create', { name: 'Original project name' })
  await project('move', { fromProjectId: DEFAULT_PROJECT_ID, projectId: group.id, conversationId: target })
  const older = await conversations.createConversation({ title: 'Older owner' })
  for (let i = 0; i < 32; i++) await conversations.createConversation({ title: `Candidate ${i}` })
  const page = (after?: HandoffCandidatePage['next']) => call<HandoffCandidatePage>('handoff_candidates', { currentOwnerId: source, after })
  let first = await page()
  assert.equal(first.items.length, 30)
  assert.ok(first.next?.cursor && !first.next.pinned)
  assert.ok(!first.items.some(row => row.id === older.id || row.id === target))

  faux.setResponses([fauxAssistantMessage('Conversation resumed')])
  await conversations.submitInput(older.id, 'Check the current work')
  await conversations.waitForIdle(older.id)
  let restarted = await page(first.next)
  assert.equal(restarted.restarted, true)
  assert.equal(restarted.items[0]?.id, older.id)

  first = restarted
  assert.ok(first.next?.cursor && !first.next.pinned)
  await conversations.updateConversation(target, { pinned: true })
  restarted = await page(first.next)
  assert.equal(restarted.restarted, true)
  assert.equal(restarted.items[0]?.id, target)

  first = restarted
  assert.ok(first.next?.cursor)
  const catalogRevision = conversations.listConversationPage({ withRevision: true, limit: 1 }).revision
  await project('update', { projectId: group.id, name: 'Renamed project' })
  assert.equal(conversations.listConversationPage({ withRevision: true, limit: 1 }).revision, catalogRevision)
  restarted = await page(first.next)
  assert.equal(restarted.restarted, true)
  assert.equal(restarted.items[0]?.projectLabel, 'Renamed project')
  assert.ok(restarted.next)
  const last = await page(restarted.next)
  assert.equal(last.restarted, undefined)
  assert.equal(last.next, undefined)
  const complete = [...restarted.items, ...last.items].map(row => row.id)
  assert.equal(complete.length, 35)
  assert.equal(new Set(complete).size, complete.length)
})

async function reviewFixture(t: TestContext) {
  const env = await fixture(t)
  const { conversations, source, target, call, faux } = env
  faux.setResponses([
    fauxToolMsg('collaboration_send', { targetConversationId: target, text: '内部要求，核对构建设置', requestId: 'build' }),
    fauxAssistantMessage('收到'), fauxAssistantMessage('收到'),
  ])
  await conversations.submitInput(source, '请交给构建会话核对')
  await conversations.waitForIdle(source)
  await conversations.waitForIdle(target)
  const [row] = (await call<MessagePage>('messages', {}, source)).items
  assert.ok(row)
  const last = (await conversations.getConversationDetail(source)).entries.at(-1)!.id
  const visible = async () => (await conversations.getConversationDetail(source, { view: 'dialogue' })).entries
    .filter(e => e.id > last && e.kind === 'pi.assistant').map(e => (e.model![0] as { content: { text: string }[] }).content.map(b => b.text).join(''))
  const reply = async (intent = 'result', replyTo = row.messageId) => {
    const result = await call<MessageReceipt>('send', { replyTo, intent, requestId: `${intent}-${replyTo}`, text: '内部回报原文' }, target)
    await conversations.waitForIdle(source)
    return result
  }
  return { ...env, visible, reply, row }
}

test.for(['result', 'blocked'] as const)('当前派工回合消费 %s 插话，旧事项单独静默验收，重试与 ack 不重复唤醒', async (intent, t) => {
  const { source, target, call, conversations, plugins, faux, row: old, visible } = await reviewFixture(t)
  const entered = deferred(), release = deferred()
  const turns: string[][] = []
  await plugins.register({ id: 'test:consumed', definePlugin(ctx) {
    ctx.hook.onTurnSettled(({ conversation, inputs }) => {
      if (conversation.id === source) turns.push(inputs.map(i => i.id))
    })
  } })
  const hold = async () => {
    entered.resolve()
    await release.promise
    return fauxToolMsg('run_action', { actionId: `${work}.messages`, input: { conversationId: source } })
  }
  const next = (role?: string) => role === 'toolResult' ? hold() : fauxAssistantMessage('收到新要求')
  faux.setResponses([
    fauxToolMsg('collaboration_send', { targetConversationId: target, text: '核对本轮发布', requestId: 'release' }),
    ctx => next(ctx.messages.at(-1)?.role), ctx => next(ctx.messages.at(-1)?.role),
    fauxAssistantMessage('本轮答复'), fauxAssistantMessage('旧事项结论'),
  ])
  let current!: MessageReceipt
  let previous!: MessageReceipt
  try {
    await conversations.submitInput(source, '请派工核对发布', { requestId: 'release-source' })
    await entered.promise
    await conversations.waitForIdle(target)
    const [request] = (await call<MessagePage>('messages', { intent: 'request' }, source)).items
    assert.ok(request && request.messageId !== old.messageId)
    previous = await call<MessageReceipt>('send', { intent: 'result', replyTo: old.messageId, text: '旧事项证据', requestId: 'older' }, target)
    assert.equal(previous.delivery, 'pending')
    const reply = (intent: string) => call<MessageReceipt>('send', { intent, replyTo: request.messageId, text: '本轮证据', requestId: intent }, target)
    assert.equal((await reply('ack')).delivery, 'stored')
    const [first, retry] = await Promise.all([reply(intent), reply(intent)])
    assert.deepEqual(first, retry)
    current = first
    assert.equal(current.delivery, 'queued')
    const queued = await conversations.readQueuedInput(source, current.submissionId!)
    assert.equal(queued?.mode, 'steer')
    assert.equal(queued.input.origin, 'agent')
    assert.match(queued.input.text, /本轮证据/)
    assert.doesNotMatch(queued.input.text, /旧事项证据|Quiet review|publish_reply/)
    const recipient = await conversations.createConversation({})
    await assertRejectsCode(() => call('handoff', { messageId: request.messageId, expectedReplyConversationId: source,
      expectedHandoffVersion: 0, targetConversationId: recipient.id, targetScope: personal }, source), 'message_conflict')
    await assertRejectsCode(() => plugins.invokeAction(work, 'publish_reply', { messageIds: [current.messageId], needsUser: true },
      { conversationId: source }, { surface: 'run_action' }), 'message_conflict')
  } finally { release.resolve() }
  await waitFor(async () => (await visible()).length === 2)
  await conversations.waitForIdle(source)
  assert.deepEqual(await visible(), ['本轮答复', '旧事项结论'])
  const detail = await conversations.getConversationDetail(source)
  const inputs = detail.entries.filter(e => e.kind === 'helmx.input').map(e => e.data as ConversationInput)
  assert.deepEqual(turns, [['release-source', current.inputId], [inputs.at(-1)?.id]])
  assert.deepEqual(inputs.slice(-2).map(i => i.quiet), [undefined, true])
  assert.deepEqual(detail.entries.at(-1)?.replySource?.detail?.ids, [previous.messageId])
  const placed = (await call<MessagePage>('messages', { messageId: current.messageId }, source)).items[0]!
  assert.equal(placed.delivery, 'delivered')
  assert.equal(placed.submissionId, current.submissionId)
})

test('两端审批解除后只合批当前回合的回复，未绑定回合的请求仍单独复核', async t => {
  const { source, target, call, conversations, plugins, faux, kernel: { asks } } = await fixture(t)
  const entered = deferred(), release = deferred()
  faux.setResponses([async () => {
    entered.resolve()
    await release.promise
    return fauxToolMsg('run_action', { actionId: `${work}.messages`, input: { conversationId: source } })
  }, ...Array.from({ length: 3 }, () => fauxAssistantMessage('已收件')), fauxAssistantMessage('本轮完成'), fauxAssistantMessage('单独复核')])
  const request = async (requestId: string, surface: 'http' | 'run_action') => {
    const row = await plugins.invokeAction(work, 'send', { targetConversationId: target, requestId, text: requestId },
      { conversationId: source }, { surface }) as MessageReceipt
    await conversations.waitForIdle(target)
    return row.messageId
  }
  const results = async () => (await call<MessagePage>('messages', { intent: 'result' }, source)).items
  const approval = (conversationId: number) => asks.createAsk({ id: `approve-${conversationId}`, conversationId, kind: 'approval',
    title: 'Proceed?', inputSchema: { type: 'object', properties: {} } })
  try {
    await conversations.submitInput(source, '并行检查')
    await entered.promise
    const ids = [await request('first', 'run_action'), await request('independent', 'http'), await request('second', 'run_action')]
    const approvals = [approval(source), approval(target)]
    await waitFor(() => asks.listAsks('pending').length === 2)
    const replies = await Promise.all(ids.map(replyTo => call<MessageReceipt>('send', {
      intent: 'result', replyTo, requestId: replyTo, text: replyTo,
    }, target)))
    assert.ok(replies.every(r => r.delivery === 'pending'))
    await asks.cancelAsk(`approve-${source}`, 'cancelled')
    await call('retry', { messageId: replies[0]!.messageId }, target)
    assert.ok((await results()).every(r => r.delivery === 'pending'))
    await asks.cancelAsk(`approve-${target}`, 'cancelled')
    await Promise.all(approvals)
    await waitFor(async () => (await results()).filter(r => r.delivery === 'queued').length === 2)
    const batch = await results()
    assert.equal(batch.find(r => r.replyTo === ids[1])?.delivery, 'pending')
    const queued = batch.filter(r => r.delivery === 'queued')
    assert.equal(queued[0]!.submissionId, queued[1]!.submissionId)
    const input = await conversations.readQueuedInput(source, queued[0]!.submissionId!)
    assert.equal(input?.mode, 'steer')
    assert.ok(!input.input.text.includes(ids[1]!))
    for (const row of queued) assert.ok(input.input.text.includes(row.messageId))
  } finally { release.resolve() }
  await waitFor(async () => (await results()).every(r => r.delivery === 'delivered'))
  await conversations.waitForIdle(source)
  const inputs = (await conversations.getConversationDetail(source)).entries.filter(e => e.kind === 'helmx.input')
  assert.deepEqual(inputs.map(e => (e.data as ConversationInput).quiet), [undefined, undefined, true])
})

test('插话在输入钩子期间失去来源回合，原消息改为静默验收且只受理一次', async t => {
  const { source, target, conversations, plugins, call, faux } = await fixture(t)
  const entered = deferred(), release = deferred()
  const attempts: string[] = []
  await plugins.register({ id: 'test:turn-boundary', definePlugin(ctx) {
    ctx.hook.onInput(async ({ input }) => {
      if (input.meta?.intent !== 'result') return
      attempts.push(input.whenBusy ?? 'default')
      if (input.whenBusy === undefined) {
        release.resolve()
        await waitFor(() => conversations.getConversation(source).status !== 'working')
      }
    })
  } })
  faux.setResponses([async () => { entered.resolve(); await release.promise; return fauxAssistantMessage('派工结束') },
    fauxAssistantMessage('收到'), fauxAssistantMessage('核实完成')])
  try {
    await conversations.submitInput(source, '检查')
    await entered.promise
    const request = await plugins.invokeAction(work, 'send', { targetConversationId: target, requestId: 'check', text: '检查' },
      { conversationId: source }, { surface: 'run_action' }) as MessageReceipt
    await conversations.waitForIdle(target)
    const report = await call<MessageReceipt>('send', { replyTo: request.messageId, intent: 'result', requestId: 'done', text: '通过' }, target)
    assert.equal(report.delivery, 'pending')
    await waitFor(async () => (await call<MessagePage>('messages', { messageId: report.messageId }, source)).items[0]?.delivery === 'delivered')
    await conversations.waitForIdle(source)
    assert.deepEqual(attempts, ['default', 'reject'])
    const entries = (await conversations.getConversationDetail(source)).entries
    const inputs = entries.filter(e => e.kind === 'helmx.input' && (e.data as ConversationInput).id === report.inputId)
    assert.equal(inputs.length, 1)
    assert.equal((inputs[0]!.data as ConversationInput).quiet, true)
    assert.deepEqual(entries.at(-1)?.replySource?.detail?.ids, [report.messageId])
  } finally { release.resolve() }
})

test('派工回合发送汇报时记录任务、模型和截至发送的用时', async t => {
  const { source, target, plugins, conversations, call, faux } = await fixture(t)
  const title = '核对构建设置'
  faux.setResponses([async () => {
    const [request] = (await call<MessagePage>('messages', { intent: 'request' }, target)).items
    return fauxToolMsg('collaboration_send', { replyTo: request!.messageId, intent: 'result', requestId: 'report', text: '核对完成' })
  }, fauxAssistantMessage('完成'), fauxAssistantMessage('完成')])
  await plugins.invokeAction(work, 'send', { requestId: 'build', targetConversationId: target, title, text: '核对设置' },
    { conversationId: source }, { surface: 'http', authKind: 'user' })
  await conversations.waitForIdle(target)
  await conversations.waitForIdle(source)
  const report = (await conversations.getConversationDetail(source, { view: 'dialogue' })).entries.at(-1)?.replySource?.detail
  assert.equal(report?.summary, title)
  assert.equal(report?.model, conversations.getConversation(target).model)
  assert.ok(report?.durationMs !== undefined && report.durationMs >= 0)
})

test('复核结果直接输出一次用户结论，内部证据、工具和重复回执保持静默', async t => {
  const { source, visible, reply, faux, row, conversations } = await reviewFixture(t)
  faux.setResponses([
    fauxToolMsg('run_action', { actionId: `${work}.messages`, input: { conversationId: source, messageId: row.messageId } }),
    fauxAssistantMessage('核实后确认构建设置正确。'),
  ])
  const result = await reply()
  assert.equal(result.delivery, 'delivered')
  const page = await conversations.getConversationDetail(source, { view: 'dialogue', turns: 1 })
  assert.deepEqual(page.entries.at(-1)?.replySource?.detail?.ids, [result.messageId])
  assert.doesNotMatch(JSON.stringify(page.entries), /内部回报原文|Quiet review/)
  assert.deepEqual(await visible(), ['核实后确认构建设置正确。'])
  assert.deepEqual(await reply(), result)
  assert.deepEqual(await visible(), ['核实后确认构建设置正确。'])
})

test('静默复核期间用户插话独立排队，不把内部复核或下一问合并成结论', async t => {
  const { source, target, call, conversations, visible, reply, faux } = await reviewFixture(t)
  const card = () => call<RelationPage>('relations', { conversationId: source, peerConversationId: target })
  const started = deferred(), resume = deferred()
  faux.setResponses([async () => { started.resolve(); await resume.promise; return fauxAssistantMessage('构建验证通过。') }, fauxAssistantMessage('这是下一问的回答。')])
  const delivered = reply()
  try {
    await started.promise
    assert.equal(conversations.getConversation(source).quiet, true)
    const review = await card()
    assert.equal(review.items[0]?.activity, 'running')
    assert.ok(review.requests?.[0]?.resultMessageId)
    const human = await conversations.submitInput(source, '下一问', { whenBusy: 'steer' })
    assert.equal(human.status, 'accepted')
    assert.equal((await conversations.readQueuedInput(source, human.submissionId))?.mode, 'followUp')
  } finally { resume.resolve() }
  const receipt = await delivered
  await conversations.waitForIdle(source)
  assert.deepEqual(await visible(), ['构建验证通过。', '这是下一问的回答。'])
  const result = (await card()).requests?.[0]
  assert.equal(result?.activity, 'idle')
  assert.equal(result?.resultMessageId, receipt.messageId)
  assert.equal(conversations.getConversation(source).unread, true)
})

test('忙时积压的独立结果合并复核，主会话普通对话和最终结论各出现一次', async t => {
  const { source, target, plugins, conversations, visible, call, faux, row } = await reviewFixture(t)
  faux.setResponses([fauxAssistantMessage('收到')])
  const second = await plugins.invokeAction(work, 'send', { targetConversationId: target, text: '再核对测试', requestId: 'tests' },
    { conversationId: source }, { surface: 'http', authKind: 'user' }) as MessageReceipt
  await conversations.waitForIdle(target)
  const entered = deferred(), release = deferred()
  faux.setResponses([async () => { entered.resolve(); await release.promise; return fauxAssistantMessage('普通答复') }, fauxAssistantMessage('构建和测试均通过。')])
  await conversations.submitInput(source, '另一件事')
  await entered.promise
  try {
    for (const replyTo of [row.messageId, second.messageId]) {
      const result = await call<MessageReceipt>('send', { intent: 'result', replyTo, text: '内部结论', requestId: replyTo }, target)
      assert.equal(result.delivery, 'pending')
    }
  } finally { release.resolve() }
  await waitFor(async () => (await visible()).length === 2)
  await conversations.waitForIdle(source)
  assert.deepEqual(await visible(), ['普通答复', '构建和测试均通过。'])
  const replies = (await call<MessagePage>('messages', { intent: 'result' }, source)).items
  assert.equal(replies.length, 2)
  assert.equal(replies[0]?.inputId, replies[1]?.inputId)
  const report = (await conversations.getConversationDetail(source, { view: 'dialogue', turns: 1 })).entries.at(-1)
  assert.deepEqual(new Set(report?.replySource?.detail?.ids), new Set(replies.map(m => m.messageId)))
})

test('合批后显式选择的阻塞被追加取代，不借用另一条结果发布内部说明', async t => {
  const { source, target, plugins, conversations, visible, call, faux, row } = await reviewFixture(t)
  faux.setResponses([fauxAssistantMessage('收到')])
  const other = await plugins.invokeAction(work, 'send', { targetConversationId: target, text: '独立测试', requestId: 'tests' },
    { conversationId: source }, { surface: 'http', authKind: 'user' }) as MessageReceipt
  await conversations.waitForIdle(target)
  const entered = deferred(), release = deferred()
  let blocked: MessageReceipt
  faux.setResponses([
    async () => { entered.resolve(); await release.promise; return fauxAssistantMessage('普通答复') },
    () => fauxToolMsg('run_action', { actionId: `${work}.publish_reply`, input: { messageIds: [blocked.messageId], needsUser: true } }),
    fauxToolMsg('collaboration_send', { intent: 'append', replyTo: row.messageId, text: '重新核验', requestId: 'fix' }),
    fauxAssistantMessage('内部返工说明'), fauxAssistantMessage('内部返工说明'),
  ])
  await conversations.submitInput(source, '另一件事')
  await entered.promise
  try {
    blocked = await call<MessageReceipt>('send', { intent: 'blocked', replyTo: row.messageId, text: '需核对', requestId: 'blocked' }, target)
    await call('send', { intent: 'result', replyTo: other.messageId, text: '测试通过', requestId: 'result' }, target)
  } finally { release.resolve() }
  await waitFor(async () => (await call<MessagePage>('messages', { intent: 'append' }, source)).items[0]?.delivery === 'delivered')
  await conversations.waitForIdle(source)
  await conversations.waitForIdle(target)
  assert.deepEqual(await visible(), ['普通答复'])
})

test.for(['separate', 'batch'] as const)('追加先回复，旧回复迟到时只公开一次新结论 (%s)', async (mode, t) => {
  const { source, target, call, conversations, visible, faux, row } = await reviewFixture(t)
  faux.setResponses([fauxAssistantMessage('收到追加')])
  const next = await call<MessageReceipt>('send', { intent: 'append', replyTo: row.messageId, requestId: 'more', text: '补测移动端' }, source)
  await conversations.waitForIdle(target)
  const send = (replyTo: string, text: string) => call<MessageReceipt>('send', { intent: 'result', replyTo, requestId: replyTo, text }, target)
  const expected = ['移动端验证通过。']
  if (mode === 'batch') {
    const started = deferred(), release = deferred()
    faux.setResponses([async () => { started.resolve(); await release.promise; return fauxAssistantMessage('普通答复') }, fauxAssistantMessage(expected[0]!)])
    await conversations.submitInput(source, '另一件事')
    await started.promise
    try {
      assert.equal((await send(next.messageId, '新结果')).delivery, 'pending')
      assert.equal((await send(row.messageId, '旧结果')).delivery, 'pending')
    } finally { release.resolve() }
    expected.unshift('普通答复')
    await waitFor(async () => (await call<MessagePage>('messages', { intent: 'result' }, source)).items.every(r => r.delivery === 'delivered'))
  } else {
    faux.setResponses([fauxAssistantMessage(expected[0]!), fauxAssistantMessage('旧答复')])
    await send(next.messageId, '新结果')
    await conversations.waitForIdle(source)
    await send(row.messageId, '旧结果')
  }
  await conversations.waitForIdle(source)
  assert.deepEqual(await visible(), expected)
  const report = (await conversations.getConversationDetail(source, { view: 'dialogue', turns: 1 })).entries.at(-1)
  const results = (await call<MessagePage>('messages', { replyTo: next.messageId, intent: 'result' }, source)).items
  assert.deepEqual(report?.replySource?.detail?.ids, [results[0]!.messageId])
})

test('复核期间发起追加，不公开内部返工说明，新要求收到回复后再汇报', async t => {
  const { source, target, call, conversations, visible, reply, faux, row } = await reviewFixture(t)
  faux.setResponses([
    fauxToolMsg('collaboration_send', { intent: 'append', replyTo: row.messageId, text: '补充移动端验证', requestId: 'fix' }),
    fauxAssistantMessage('内部处理'), fauxAssistantMessage('内部处理'),
  ])
  await reply()
  await conversations.waitForIdle(target)
  assert.deepEqual(await visible(), [])
  const [correction] = (await call<MessagePage>('messages', { intent: 'append' }, source)).items
  assert.ok(correction)
  faux.setResponses([fauxAssistantMessage('已验证移动端。')])
  await reply('result', correction.messageId)
  assert.deepEqual(await visible(), ['已验证移动端。'])
})

test('阻塞默认静默，需要用户决定时只公开一次明确的问题', async t => {
  const first = await reviewFixture(t)
  assert.equal(first.conversations.getConversation(first.source).unread, true)
  first.faux.setResponses([fauxAssistantMessage('正在检查阻塞')])
  await first.reply('blocked')
  assert.deepEqual(await first.visible(), [])
  assert.equal(first.conversations.getConversation(first.source).unread, true)
  await assertRejectsCode(() => first.call('publish_reply', { messageIds: [first.row.messageId] }, first.source), 'message_conflict')
  const next = await reviewFixture(t)
  next.faux.setResponses([async () => {
    const page = await next.call<MessagePage>('messages', { intent: 'blocked' }, next.source)
    return fauxToolMsg('run_action', { actionId: `${work}.publish_reply`, input: { messageIds: [page.items[0]!.messageId], needsUser: true } })
  }, fauxAssistantMessage('需要发布到哪个环境？')])
  await next.reply('blocked')
  assert.deepEqual(await next.visible(), ['需要发布到哪个环境？'])
})

test('静默决定在生成失败后可重启续跑，发布权限不传给其他回合', async t => {
  const { source, target, kernel, conversations, call, reply, faux, row } = await reviewFixture(t)
  faux.setResponses([async () => {
    const page = await call<MessagePage>('messages', { intent: 'blocked' }, source)
    return fauxToolMsg('run_action', { actionId: `${work}.publish_reply`, input: { messageIds: [page.items[0]!.messageId], needsUser: true } })
  }, fauxAssistantMessage('内部文字', { stopReason: 'error', errorMessage: 'boom' })])
  await reply('blocked')
  assert.equal(conversations.getConversation(source).status, 'error')
  await kernel.close()
  const restarted = await openMinimalRuntime([messages, createProjectsPlugin()], { dataDir: kernel.dataDir, t })
  const next = restarted.kernel.conversations
  restarted.faux.setResponses([fauxAssistantMessage('请选择环境。'), fauxAssistantMessage('内部检查')])
  await next.continueConversation(source)
  await next.waitForIdle(source)
  const dialogue = async () => (await next.getConversationDetail(source, { view: 'dialogue', turns: 2 })).entries
  const page = await dialogue()
  assert.equal(page.at(-1)?.replySource?.label, `协作受阻 · #${target}`)
  assert.equal(page.at(-1)?.replySource?.detail?.renderer, 'collaboration:blocked')
  assert.match(JSON.stringify(page.at(-1)), /请选择环境/)
  await restarted.kernel.plugins.invokeAction(work, 'send', { requestId: 'other', replyTo: row.messageId, intent: 'blocked', text: '另一次临时阻塞' }, { conversationId: target })
  await next.waitForIdle(source)
  assert.deepEqual(await dialogue(), page)
})

test('静默复核已收到结果时拒绝交接，原收件人正常公开一次结论', async t => {
  const { source, call, reply, faux, row, visible, conversations } = await reviewFixture(t)
  const next = await conversations.createConversation({ title: 'New recipient' })
  faux.setResponses([async () => {
    await assertRejectsCode(() => call('handoff', { messageId: row.messageId, expectedReplyConversationId: source, expectedHandoffVersion: 0, targetConversationId: next.id, targetScope: personal }, source), 'message_conflict')
    return fauxAssistantMessage('已核实结果。')
  }])
  await reply()
  assert.deepEqual(await visible(), ['已核实结果。'])
  assert.equal((await call<MessagePage>('messages', { messageId: row.messageId }, source)).items[0]?.replyConversationId, source)
  assert.equal((await call<MessagePage>('messages', { intent: 'result' }, next.id)).total, 0)
})

test('协作停用期间删除附件收件人，重启对账保留原记录并允许执行会话加入项目', async t => {
  const { source, target, call, conversations, plugins, faux } = await fixture(t)
  const entered = deferred(), release = deferred()
  faux.setResponses([fauxAssistantMessage('收到'), async () => { entered.resolve(); await release.promise; return fauxAssistantMessage('完成') }])
  const row = await call<MessageReceipt>('send', { targetConversationId: target, requestId: 'check', text: '请检查' }, source)
  await conversations.waitForIdle(target)
  const file = await conversations.createArtifact(target, { name: 'report.txt', bytes: Buffer.from('private'), mimeType: 'text/plain' })
  await conversations.submitInput(source, '另一件事')
  await entered.promise
  try {
    const result = await call<MessageReceipt>('send', { requestId: 'result', intent: 'result', replyTo: row.messageId,
      text: '含附件的结果', expectedScope: personal, attachments: [file.id] }, target)
    assert.equal(result.delivery, 'pending')
    await plugins.disable(work)
  } finally { release.resolve() }
  await conversations.waitForIdle(source)
  await conversations.deleteConversation(source)
  await plugins.enable(work)
  const [stored] = (await call<MessagePage>('messages', { intent: 'result' }, target)).items
  assert.equal(stored?.delivery, 'stored')
  assert.equal(stored.targetConversationId, source)
  assert.equal(stored.attachments?.length, 1)
  assert.equal((await conversations.readAuthorizedArtifact(target, file.id)).metadata.name, 'report.txt')
  const group = await plugins.invokeAction(projects, 'create', { name: 'Release' }) as Project
  await plugins.invokeAction(projects, 'move', { fromProjectId: DEFAULT_PROJECT_ID, projectId: group.id, conversationId: target })
})

test('跨项目发送只关联可见会话，不共享动态，项目移动后不再暴露关系', async t => {
  const { project, source, target, call, conversations, faux } = await fixture(t)
  const a = await project('create', { name: 'Development' })
  const b = await project('create', { name: 'Release' })
  await project('move', { fromProjectId: DEFAULT_PROJECT_ID, projectId: a.id, conversationId: source })
  await project('move', { fromProjectId: DEFAULT_PROJECT_ID, projectId: b.id, conversationId: target })
  const scope = { pluginId: projects, id: b.id }
  faux.setResponses([fauxAssistantMessage('Received')])
  const row = await call<MessageReceipt>('send', { targetConversationId: target, targetScope: scope, text: 'Check', requestId: 'review' }, source)
  await conversations.waitForIdle(target)
  assert.equal((await call<MessagePage>('messages', { scope })).total, 1)
  const relations = (conversationId: number) => call<RelationPage>('relations', { conversationId })
  assert.deepEqual((await relations(source)).items, [{ conversationId: target, restricted: true, updatedAt: row.createdAt }])
  assert.deepEqual((await relations(target)).items, [{ conversationId: source, source: true, restricted: true, updatedAt: row.createdAt }])
  await call('stop_waiting', { messageId: row.messageId }, source)
  await project('move', { projectId: a.id, fromProjectId: b.id, conversationId: target })
  assert.equal((await relations(source)).items.length, 0)
  assert.equal((await call<MessagePage>('messages', { scope })).total, 0)
})

test('压缩并重启后从原消息恢复要求与发送回执，重复请求不再唤醒', async t => {
  const { source, target, conversations, kernel, faux, call } = await fixture(t)
  const input = { requestId: 'keep', targetConversationId: target, text: 'Original requirements' }
  faux.setResponses([fauxAssistantMessage('Received'), fauxAssistantMessage('s1'), fauxAssistantMessage('s2'), fauxAssistantMessage('s3'), fauxAssistantMessage('summary')])
  const row = await call<MessageReceipt>('send', input, source)
  await conversations.waitForIdle(target)
  for (const prefix of ['one', 'two', 'three']) {
    await conversations.submitInput(source, `${prefix} ${'大规模上下文素材。'.repeat(5000)}`)
    await conversations.waitForIdle(source)
  }
  await conversations.compactConversation(source)
  await conversations.waitForIdle(source)
  await waitFor(async () => (await conversations.getConversationDetail(source)).entries.some(e => e.kind === 'pi.compaction'))
  await kernel.close()
  const next = await openMinimalRuntime([messages, createProjectsPlugin()], { t, dataDir: kernel.dataDir })
  const invoke = (action: string, input: object) => next.kernel.plugins.invokeAction(work, action, input, { conversationId: source })
  assert.deepEqual(await invoke('send', input), row)
  const page = await invoke('messages', { messageId: row.messageId }) as MessagePage
  assert.equal(page.items[0]?.text, input.text)
  assert.equal(page.items[0]?.waiting, true)
  assert.equal((await next.kernel.conversations.getConversationDetail(target)).entries.filter(e => e.kind === 'helmx.input').length, 1)
})

test('discussion and delegation reject a stale scope after a move', async t => {
  const { project, call, source } = await fixture(t)
  const { id } = await project('create', { name: 'Alpha' })
  const expectedScope = { pluginId: projects, id }
  const discussion = { conversationId: source, suggestions: [{ title: 'Review', draft: 'Check it' }] }
  const suggest = (scope: typeof expectedScope) => call<DiscussionDestination>('suggest_discussion', { ...discussion, expectedScope: scope }, source)
  assert.deepEqual((await suggest(personal)).scope, personal)
  await project('move', { fromProjectId: DEFAULT_PROJECT_ID, projectId: id, conversationId: source })
  await assertRejectsCode(() => suggest(personal), 'discussion_source_changed', 409)
  assert.deepEqual((await suggest(expectedScope)).scope, expectedScope)
  const other = await project('create', { name: 'Beta' })
  await project('move', { projectId: other.id, fromProjectId: id, conversationId: source })
  await assertRejectsCode(() => suggest(expectedScope), 'discussion_source_changed', 409)
  const delegate = (scope: typeof expectedScope) => call('send', { requestId: 'check', text: 'Check it', expectedScope: scope }, source)
  await assertRejectsCode(() => delegate(expectedScope), 'message_scope_changed', 409)
})

test.for(['move', 'disable', 'reload', 'disabled before send'])('discussion source guard during submission (%s)', async (change, t) => {
  const { plugins, source, target, project, call, conversations, faux } = await fixture(t)
  const { id: projectId } = await project('create', { name: 'Design' })
  for (const conversationId of [source, target]) await project('move', { fromProjectId: DEFAULT_PROJECT_ID, projectId, conversationId })
  const { reference } = await call<DiscussionDestination>('suggest_discussion', {
    conversationId: source, suggestions: [{ title: 'Focus', draft: 'What should receive focus?' }],
  }, source)
  const meta = { [projects]: { scopeId: projectId } }
  if (change === 'disabled before send') {
    await plugins.disable(work)
    await assertRejectsCode(() => conversations.submitInput(target, 'Discuss', { references: [reference], meta }), 'reference_provider_unavailable')
    assert.equal((await project<{ project: Project }>('current', { conversationId: target })).project.id, projectId)
    return
  }
  // The last resolver holds the submission open until the source or its provider has changed.
  const last = { provider: 'ext:slow', kind: 'document', id: 'last', label: 'Last' }
  await plugins.register({ id: last.provider, definePlugin(ctx) {
    ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
      async resolve() {
        if (change === 'move') {
          const other = await project('create', { name: 'Other' })
          await project('move', { projectId: other.id, fromProjectId: projectId, conversationId: source })
        } else {
          await plugins.disable(work)
          if (change === 'reload') await plugins.enable(work)
        }
        return { content: 'done' }
      },
    })
  } })
  faux.setResponses([fauxAssistantMessage('Unexpected input')])
  await assertRejectsCode(() => conversations.submitInput(target, 'Discuss', { references: [reference, last], meta }),
    change === 'move' ? 'discussion_source_changed' : 'reference_provider_unavailable')
  assert.ok(!(await conversations.getConversationDetail(target)).entries.some(e => e.kind === 'helmx.input'))
})

test('空闲会话在项目间移动，停用协作后项目活动、归属与成果查询仍然可用', async t => {
  const { project, source, plugins } = await fixture(t)
  const a = await project('create', { name: 'A' })
  const b = await project('create', { name: 'B' })
  await project('move', { fromProjectId: DEFAULT_PROJECT_ID, projectId: a.id, conversationId: source })
  const read = async (projectId: string) => (await project<ConversationActivity>('activity', { projectId })).items[0]!
  assert.equal((await read(a.id)).conversation.id, source)
  await project('move', { projectId: b.id, fromProjectId: a.id, conversationId: source })
  assert.equal((await read(b.id)).bucket, 'idle')
  await project('move', { fromProjectId: b.id, projectId: DEFAULT_PROJECT_ID, conversationId: source })
  await project('move', { fromProjectId: DEFAULT_PROJECT_ID, projectId: b.id, conversationId: source })
  await plugins.disable(work)
  assert.equal((await read(b.id)).bucket, 'idle')
  assert.deepEqual(await project('artifacts', { projectId: b.id }), { total: 0, items: [] })
  await plugins.enable(work)
  assert.equal((await read(b.id)).bucket, 'idle')
  await project('delete', { projectId: b.id })
})
