import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { conversationResource, type ResourceRef } from '@helmx/protocol'
import { test, type TestContext } from 'vitest'
import { createCollaborationPlugin, COLLABORATION_PLUGIN_ID as plugin } from '../src/collaboration.js'
import type { DiscussionSource } from '../src/collaboration/discussion.js'
import type { MessagePage, MessageReceipt } from '../src/collaboration/message-contracts.js'
import { createProjectsPlugin } from '../src/projects.js'
import { deferred, openMinimalRuntime, useTempDir as tempDir, waitFor } from './helpers/plugin-test-env.js'

const denied = { code: 'resource_forbidden', status: 403 }
async function setup(t: TestContext) {
  const dataDir = tempDir(t, 'collaboration-')
  let onAdmission = () => {}
  const boot = () => openMinimalRuntime([createProjectsPlugin(), createCollaborationPlugin(), {
    id: 'test:admission', definePlugin(ctx) {
      ctx.hook.onInput(({ input }) => { if (input.meta?.renderer === 'collaboration:message') onAdmission() })
    },
  }], { t, dataDir })
  const runtime = await boot()
  const { conversations, plugins } = runtime.kernel
  const { id: source } = await conversations.createConversation({})
  const { id: target } = await conversations.createConversation({})
  const { id: actor } = await conversations.createConversation({})
  const call = <T = unknown>(action: string, input: object) => plugins.invokeAction(plugin, action, input, { conversationId: actor }, { surface: 'run_action' }) as Promise<T>
  const restrict = (...grants: [number | ResourceRef, string][]) => {
    const dir = join(dataDir, 'resource-access')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [
      { id: `agent:${actor}`, groups: [], grants: [
        { scope: { provider: 'core:hub', kind: 'hub', id: 'local' }, role: 'Admin' },
        ...grants.map(([scope, role]) => ({ scope: typeof scope === 'number' ? conversationResource(scope) : scope, role })),
      ] },
    ] }))
  }
  return { ...runtime, boot, conversations, source, target, actor, call, restrict, beforeCommit(fn: () => void) { onAdmission = fn } }
}

test('代发复核双方和目标执行权，按消息实例过滤历史、关系、计数和重试', async t => {
  const { call, source, target, actor, faux, conversations, restrict, beforeCommit, kernel } = await setup(t)
  const input = { sourceConversationId: source, targetConversationId: target, text: 'Review', requestId: 'review' }
  const send = () => call<MessageReceipt>('send', input)
  const global = () => call<MessagePage>('messages', { range: 'global' })
  for (const id of [source, target]) {
    restrict([id, 'Viewer'])
    await assert.rejects(send(), denied)
    assert.equal((await global()).total, 0)
  }
  restrict()
  beforeCommit(() => restrict([source, 'Viewer']))
  await assert.rejects(send(), denied)
  assert.equal(faux.state.callCount, 0)
  beforeCommit(() => {})
  restrict([source, 'Participant'], [target, 'Participant'])
  faux.setResponses([fauxAssistantMessage('Reviewed')])
  const { messageId } = await send()
  const caller = { surface: 'plugin', callerPluginId: 'builtin:workflow' } as const
  const prepared = kernel.plugins.prepareAction(plugin, 'send', input, { conversationId: actor }, caller)
  assert.deepEqual(prepared.resources, [{ provider: plugin, kind: 'message', id: messageId }])
  const replay = () => kernel.plugins.prepareAction(plugin, 'send', input, { conversationId: actor, expectedTarget: prepared.target, readResult: true }, caller)
  assert.equal(replay().target, prepared.target)
  await conversations.waitForIdle(target)
  assert.equal((await global()).items[0]?.messageId, messageId)
  await assert.rejects(call('stop_waiting', { messageId, conversationId: source }), denied)
  for (const ref of [source, target, { provider: plugin, kind: 'message', id: messageId }]) {
    restrict([ref, 'None'])
    assert.deepEqual(await global(), { items: [], unavailable: [], total: 0 })
    await assert.rejects(send(), denied)
    assert.throws(replay, denied)
    if (ref !== source) assert.deepEqual(await call('relations', { conversationId: source }), { items: [] })
  }
  restrict([source, 'Editor'])
  await call('stop_waiting', { messageId, conversationId: source })
  assert.equal((await global()).items[0]?.stoppedWaiting, true)
  assert.equal(faux.state.callCount, 1)
})

test('来源、对端和话题授权分别限制讨论建议、带回、话题列表、活动与产物', async t => {
  const { source, target, call, restrict, conversations, faux } = await setup(t)
  const route = { conversationId: source, targetConversationId: target }
  const proposal = { conversationId: source, suggestions: [{ title: 'Review', draft: 'Check', targetConversationId: target }] }
  restrict([target, 'None'])
  await assert.rejects(call('discussion_source', route), denied)
  await assert.rejects(call('suggest_discussion', proposal), denied)
  for (const action of ['activity', 'artifacts']) await assert.rejects(call(action, { conversationIds: [source, target] }), denied)
  restrict([target, 'Viewer'])
  const { reference, scope } = await call<DiscussionSource>('discussion_source', route)
  faux.setResponses([fauxAssistantMessage('Reviewed')])
  await conversations.submitInput(target, 'Discuss', { references: [reference] })
  await conversations.waitForIdle(target)
  const topics = () => call<{ topics: object[] }>('topics', { conversationId: source })
  const bring = () => call('bring_back', { scope, conversationId: target, sourceConversationId: source, requestId: 'report', expectedCreatedAt: null, text: 'Done' })
  assert.equal((await topics()).topics.length, 1)
  await assert.rejects(bring(), denied)
  restrict([source, 'Viewer'])
  await assert.rejects(bring(), denied)
  restrict([source, 'Editor'], [target, 'Editor'])
  await bring()
  for (const ref of [target, { provider: plugin, kind: 'topic', id: `${source}:${target}` }]) {
    restrict([ref, 'None'])
    assert.deepEqual(await topics(), { topics: [] })
    await assert.rejects(bring(), denied)
  }
})

test('已暂存的回复重启后受原发送者委托限制，恢复权限才投递一次', async t => {
  const { call, source, target, faux, conversations, restrict, close, boot, kernel } = await setup(t)
  faux.setResponses([fauxAssistantMessage('Checking')])
  const { messageId } = await call<MessageReceipt>('send', { sourceConversationId: source, targetConversationId: target, text: 'Check', requestId: 'check' })
  await conversations.waitForIdle(target)
  const approval = kernel.asks.createAsk({ id: 'hold', conversationId: source, kind: 'approval', title: 'Hold', inputSchema: { type: 'object', properties: {} } })
  await waitFor(() => kernel.asks.listPendingByConversation(source).length === 1)
  const reply = await call<MessageReceipt>('send', { sourceConversationId: target, replyTo: messageId, intent: 'result', text: 'Done', requestId: 'result' })
  assert.equal(reply.delivery, 'pending')
  restrict([source, 'Viewer'])
  await kernel.asks.cancelAsk('hold', 'superseded')
  await approval
  await close()
  const next = await boot()
  const read = async () => (await next.kernel.plugins.invokeAction(plugin, 'messages', { conversationId: source, messageId: reply.messageId }) as MessagePage).items[0]!
  assert.equal((await read()).delivery, 'pending')
  assert.equal(next.faux.state.callCount, 0)
  restrict()
  next.faux.setResponses([fauxAssistantMessage('Verified')])
  await next.kernel.plugins.invokeAction(plugin, 'retry', { conversationId: target, messageId: reply.messageId })
  await next.kernel.conversations.waitForIdle(source)
  assert.equal((await read()).delivery, 'delivered')
  assert.equal(next.faux.state.callCount, 1)
})

test('跨会话等待要求能读事件来源，实时订阅和重启回放都受原委托约束', async t => {
  const { call, source, target, actor, restrict, conversations, faux, boot, close } = await setup(t)
  const input = { conversationId: source, requestId: 'ping', wait: { kind: 'message', conversationId: target } }
  restrict([target, 'None'])
  await assert.rejects(call('wait', input), denied)
  restrict([source, 'Viewer'])
  await assert.rejects(call('wait', input), denied)
  restrict([source, 'Participant'], [target, 'Viewer'])
  const wait = await call('wait', input)
  assert.doesNotMatch(JSON.stringify(wait), /delegation|subjects/)
  await assert.rejects(call('wait_cancel', { conversationId: source, requestId: 'ping' }), denied)
  restrict([target, 'None'])
  assert.deepEqual(await call('waits', { conversationId: source }), { items: [] })
  faux.setResponses([fauxAssistantMessage('Hidden')])
  await conversations.submitInput(target, 'Event', { origin: 'human' })
  await conversations.waitForIdle(target)
  assert.equal(conversations.getConversation(source).lastEntryId, 0)
  await close()
  const next = await boot()
  const list = () => next.kernel.plugins.invokeAction(plugin, 'waits', { conversationId: source }, { conversationId: actor }, { surface: 'run_action' })
  assert.deepEqual(await list(), { items: [] })
  await next.kernel.plugins.disable(plugin)
  assert.equal(next.kernel.conversations.getConversation(source).lastEntryId, 0)
  restrict()
  next.faux.setResponses([fauxAssistantMessage('Awake')])
  await next.kernel.plugins.enable(plugin)
  await waitFor(async () => JSON.stringify(await list()).includes('submitted'))
  await next.kernel.conversations.waitForIdle(source)
  assert.equal(next.kernel.conversations.getConversation(source).completionSeq, 1)
})

test('咨询复用同一请求时分别复核当前读者和原始来源，禁止读取被撤权目标的答案', async t => {
  const { call, source, target, faux, restrict, kernel } = await setup(t)
  const input = { conversationId: source, requestId: 'question', text: 'Check', targetConversationId: target }
  const status = () => call('consult_status', { conversationId: source, requestId: input.requestId })
  restrict([target, 'None'])
  await assert.rejects(call('consult', input), denied)
  restrict()
  const started = deferred(), release = deferred()
  faux.setResponses([async () => { started.resolve(); await release.promise; return fauxAssistantMessage('Answer') }])
  const first = kernel.plugins.invokeAction(plugin, 'consult', input)
  try {
    await started.promise
    restrict([target, 'None'])
    await assert.rejects(call('consult', input), denied)
    await assert.rejects(status(), denied)
    await assert.rejects(call('consult_cancel', { conversationId: source, requestId: input.requestId }), denied)
  } finally { release.resolve() }
  await first
  await assert.rejects(status(), denied)
  restrict([source, 'Viewer'], [target, 'Viewer'])
  assert.match(JSON.stringify(await status()), /Answer/)
  assert.equal(faux.state.callCount, 1)
})
