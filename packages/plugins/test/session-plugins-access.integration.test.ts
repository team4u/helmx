import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { conversationResource, type ResourceRef } from '@helmx/protocol'
import { test, vi, type TestContext } from 'vitest'
import { createMemoryPlugin } from '../src/memory.js'
import { createContextReceiptPlugin, CONTEXT_RECEIPT_DOC, CONTEXT_RECEIPT_PLUGIN_ID as receipt } from '../src/context-receipt.js'
import { createFollowUpPlugin, FOLLOW_UP_PLUGIN_ID as followUp } from '../src/follow-up.js'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID as projects } from '../src/projects.js'
import { createStepsPlugin, STEPS_PLUGIN_ID as steps, STEPS_RECORD_DOC, STEPS_SESSION_DOC, STEPS_TOOL_UPDATE } from '../src/steps.js'
import { createTitlePlugin, TITLE_PLUGIN_ID as title } from '../src/title.js'
import { createTokenSpeedPlugin, TOKEN_SPEED_PLUGIN_ID as speed } from '../src/token-speed.js'
import { DOC_WRITE_INTERVAL_MS, TOKEN_SPEED_DOC } from '../src/token-speed/contracts.js'
import { blkStart, chunk, reqStart } from './helpers/token-speed-events.js'
import { deferred, openMinimalRuntime } from './helpers/plugin-test-env.js'

const query = { surface: 'http', authKind: 'user', intent: 'query' } as const
const forbidden = { code: 'resource_forbidden', status: 403 }
const writeDenied = { code: 'action_not_read_only', status: 403 }

async function setup(t: TestContext, ...extras: Parameters<typeof openMinimalRuntime>[0]) {
  const { kernel, dataDir, faux } = await openMinimalRuntime([
    createProjectsPlugin(), createTitlePlugin(), createFollowUpPlugin(), createStepsPlugin(), createContextReceiptPlugin(), createTokenSpeedPlugin(), ...extras,
  ], { t })
  const { conversations, plugins } = kernel
  await plugins.setConfig(followUp, { enabled: true, model: 'faux/faux-1' })
  const { id } = await conversations.createConversation({ title: 'Original' })
  const target = { conversationId: id }
  const owner = plugins.resolveConversationMembership(id)!.owner
  const dir = join(dataDir, 'resource-access')
  const restrict = (subject: string, role: 'None' | 'Viewer' | 'Participant' | 'Editor', scope: ResourceRef = owner) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [
      { id: subject, groups: [], grants: [{ scope, role }] },
    ] }))
  }
  const turn = async () => {
    faux.setResponses([fauxAssistantMessage('Double the delay up to a fixed ceiling.')])
    await conversations.submitInput(id, 'How should I retry failed requests?')
    await conversations.waitForIdle(id)
    const detail = await conversations.getConversationDetail(id, { view: 'dialogue', turns: 3 })
    return { ...target, completionSeq: detail.completionSeq, entryId: detail.entries.findLast(e => e.kind === 'pi.assistant')!.id }
  }
  const update = () => plugins.executeTool(STEPS_TOOL_UPDATE, { steps: [{ title: 'Inspect', status: 'pending' }] }, target)
  const doc = (plugin: string, name: string) => plugins.getPublicSessionDoc(plugin, name, id).value
  return { kernel, conversations, plugins, faux, id, owner, target, restrict, turn, update, doc }
}

test('项目只读授权可读回执和清单，生成、工具及改写分别校验，显式目标不替换调用者', async t => {
  const { plugins, conversations, faux, id, target, restrict, turn, update, doc } = await setup(t)
  const input = await turn()
  await update()
  const original = doc(steps, STEPS_SESSION_DOC)
  const source = await conversations.createConversation({ title: 'Source' })
  const fromSource = (plugin: string, action: string) => plugins.invokeAction(plugin, action, target, { conversationId: source.id }, { surface: 'run_action' })
  restrict(`agent:${source.id}`, 'None', conversationResource(id))
  for (const [plugin, action] of [[steps, 'get'], [steps, 'dismiss'], [receipt, 'get'], [receipt, 'history'], [title, 'generate']] as const) {
    await assert.rejects(fromSource(plugin, action), forbidden)
  }
  restrict('user:owner', 'Viewer')
  assert.deepEqual(await plugins.invokeAction(steps, 'get', {}, target, query), original)
  assert.ok((await plugins.invokeAction(receipt, 'get', target, {}, query) as { latest: unknown }).latest)
  assert.equal((await plugins.invokeAction(receipt, 'history', {}, target, query) as { totalStored: number }).totalStored, 1)
  for (const [plugin, action] of [[title, 'generate'], [steps, 'dismiss'], [steps, 'clear']] as const) {
    await assert.rejects(plugins.invokeAction(plugin, action, target, {}, query), writeDenied)
    await assert.rejects(plugins.invokeAction(plugin, action, target), forbidden)
  }
  const predict = () => plugins.invokeAction(followUp, 'generate', input, target, query)
  await assert.rejects(predict(), forbidden)
  restrict(`agent:${id}`, 'Viewer')
  await assert.rejects(update(), forbidden)
  await assert.rejects(predict(), forbidden)
  assert.deepEqual(doc(steps, STEPS_SESSION_DOC), original)
  assert.equal(faux.state.callCount, 1)
  restrict('user:owner', 'Participant')
  await assert.rejects(plugins.invokeAction(title, 'generate', target), forbidden)
  faux.setResponses([fauxAssistantMessage('["Can I add jitter?"]')])
  assert.deepEqual(await predict(), { suggestions: ['Can I add jitter?'] })
  assert.deepEqual(await predict(), { suggestions: ['Can I add jitter?'] })
  restrict('user:owner', 'Viewer')
  await assert.rejects(predict(), forbidden)
  assert.equal(faux.state.callCount, 2)
})

test('来源只有运行权限时主回合正常完成，后台标题、清单结算和遥测均不写回', async t => {
  const { plugins, conversations, kernel, id, restrict, turn, update, doc, faux } = await setup(t)
  await update()
  const record = () => kernel.sessionDocStore.get(steps, STEPS_RECORD_DOC, id)
  const before = record()
  await conversations.updateConversation(id, { title: 'How should I retry failed requests?' })
  restrict(`agent:${id}`, 'Participant')
  await turn()
  assert.equal(faux.state.callCount, 1)
  assert.equal(conversations.getConversation(id).title, 'How should I retry failed requests?')
  assert.deepEqual(record(), before)
  assert.equal(doc(receipt, CONTEXT_RECEIPT_DOC), null)
  assert.equal(doc(speed, TOKEN_SPEED_DOC), null)
  await plugins.disable(steps)
  await plugins.enable(steps)
  assert.equal(doc(steps, STEPS_SESSION_DOC), null)
  assert.deepEqual(record(), before)
  restrict(`agent:${id}`, 'Editor')
  await plugins.disable(steps)
  await plugins.enable(steps)
  assert.ok(doc(steps, STEPS_SESSION_DOC))
})

test('清单落盘等待期间撤权，已提交的版本不再投影，排队的清空也不提交', async t => {
  const { kernel, plugins, target, id, restrict, update, doc } = await setup(t)
  await update()
  const previous = doc(steps, STEPS_SESSION_DOC)
  const started = deferred<void>()
  const release = deferred<void>()
  const store = kernel.sessionDocStore
  const flush = store.flush.bind(store)
  const spy = vi.spyOn(store, 'flush').mockImplementationOnce(async () => {
    await flush()
    started.resolve()
    await release.promise
  })
  const writing = update()
  try {
    await started.promise
    const queued = plugins.invokeAction(steps, 'clear', target)
    restrict(`plugin:${steps}`, 'Viewer')
    release.resolve()
    await Promise.all([assert.rejects(writing, forbidden), assert.rejects(queued, forbidden)])
    assert.deepEqual(doc(steps, STEPS_SESSION_DOC), previous)
    const result = await plugins.invokeAction(steps, 'get', target, {}, query) as { version: number }
    assert.equal(result.version, 2)
    assert.equal(spy.mock.calls.length, 1)
    assert.ok(store.get(steps, STEPS_RECORD_DOC, id))
  } finally {
    release.resolve()
    spy.mockRestore()
  }
})

test('测速延迟发布复核原委托，即使刷新配置也不能把拒绝的样本写回', async t => {
  const { plugins, id, kernel, restrict, doc } = await setup(t)
  const stream = kernel.events.dispatchTransientStream.bind(kernel.events)
  const read = () => doc(speed, TOKEN_SPEED_DOC)
  const send = () => plugins.withInvocation({ surface: 'run_action' }, 42, async () => {
    await stream(reqStart(1, 0, 1, id))
    await stream(blkStart(1, 100, 'text', { conversationId: id }))
    await stream(chunk(1, 100, 'text', 400, { conversationId: id }))
    await stream(chunk(1, 130, 'text', 400, { conversationId: id }))
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await send()
    const initial = read()
    assert.equal((initial as { outputTokens: number }).outputTokens, 100)
    restrict('agent:42', 'Viewer')
    vi.advanceTimersByTime(DOC_WRITE_INTERVAL_MS)
    assert.deepEqual(read(), initial)
    await plugins.runHook('turn_settled', { conversation: kernel.conversations.getConversation(id), inputs: [], outcome: 'completed', settledAt: 200 })
    assert.deepEqual(read(), initial)
    restrict('agent:42', 'Editor')
    await send()
    restrict('agent:42', 'None')
    await plugins.setConfig(speed, { slidingWindowMs: 2000 })
    vi.advanceTimersByTime(DOC_WRITE_INTERVAL_MS)
    assert.deepEqual(read(), initial)
  } finally { vi.useRealTimers() }
})

test('回复预测复用前仍按受限进程的动作清单读取记忆，不复用其他调用者的结果', async t => {
  const { plugins, target, turn, faux } = await setup(t, createMemoryPlugin())
  const input = await turn()
  const predict = (allowActions: string[]) => plugins.invokeAction(followUp, 'generate', input, target,
    { surface: 'http', authKind: 'process', allowActions, intent: 'query' })
  const allowed = [`${followUp}.generate`, 'builtin:memory.get']
  faux.setResponses([fauxAssistantMessage('["What else should I measure?"]')])
  await predict(allowed)
  await assert.rejects(predict([`${followUp}.generate`]), { code: 'process_token_action_forbidden' })
  assert.equal(faux.state.callCount, 2)
})

for (const plugin of [title, followUp]) test(`${plugin} 在途撤权拒绝交付，移出再移回也不能复用旧归属`, async t => {
  const { plugins, conversations, faux, id, owner, target, restrict, turn } = await setup(t)
  const anchor = await turn()
  const input = plugin === title ? target : anchor
  const generate = () => plugins.invokeAction(plugin, 'generate', input)
  const other = await plugins.invokeAction(projects, 'create', { name: 'Other' }) as { id: string }
  const move = (fromProjectId: string, projectId: string) => plugins.invokeAction(projects, 'move', { ...target, fromProjectId, projectId })
  for (const change of ['revoke', 'move']) {
    const started = deferred<void>()
    const release = deferred<void>()
    faux.setResponses([async () => {
      started.resolve()
      await release.promise
      return fauxAssistantMessage(plugin === title ? 'Late title' : '["What is the retry limit?"]')
    }])
    const pending = generate()
    try {
      await Promise.race([started.promise, pending.then(() => assert.fail('generation skipped'))])
      await assert.rejects(plugins.disable(plugin, { force: true }), { code: 'plugin_has_live_tasks' })
      if (change === 'revoke') {
        restrict('user:owner', 'Viewer')
        await assert.rejects(generate(), forbidden)
      } else {
        await move(owner.id, other.id)
        await move(other.id, owner.id)
      }
    } finally { release.resolve() }
    await assert.rejects(pending, change === 'revoke' ? forbidden : { code: 'project_membership_conflict' })
    assert.equal(conversations.getConversation(id).title, 'Original')
    restrict(`plugin:${plugin}`, 'Editor')
  }
  await plugins.disable(plugin)
  await assert.rejects(generate())
  assert.ok(!plugins.listUi().some(item => item.pluginId === plugin))
})
