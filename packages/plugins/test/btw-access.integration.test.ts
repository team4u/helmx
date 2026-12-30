import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { conversationResource } from '@helmx/protocol'
import { test, type TestContext } from 'vitest'
import { createBtwPlugin, BTW_PLUGIN_ID as plugin, BTW_SESSION_DOC, type BtwAskResult } from '../src/btw.js'
import { createProjectsPlugin } from '../src/projects.js'
import { deferred, openMinimalRuntime } from './helpers/plugin-test-env.js'

const denied = { code: 'resource_forbidden', status: 403 }
async function setup(t: TestContext) {
  const { kernel, faux, dataDir, close } = await openMinimalRuntime([createProjectsPlugin(), createBtwPlugin()], { t })
  const { conversations, plugins } = kernel
  const { id: parent } = await conversations.createConversation({})
  const { id: actor } = await conversations.createConversation({})
  const call = <T = unknown>(action: string, input: object = {}) => plugins.invokeAction(plugin, action, { conversationId: parent, ...input }, { conversationId: actor }, { surface: 'run_action' }) as Promise<T>
  const ask = (input: object = {}) => call<BtwAskResult>('ask', { question: 'Review', keepOpen: true, ...input })
  function restrict(id: number, role: string) {
    const dir = join(dataDir, 'resource-access')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [{
      id: `agent:${actor}`, groups: [], grants: [
        { scope: { provider: 'core:hub', kind: 'hub', id: 'local' }, role: 'Admin' }, { scope: conversationResource(id), role },
      ],
    }] }))
  }
  return { conversations, plugins, faux, restrict, parent, actor, call, ask, close, dataDir }
}

test('临时问先核对具体父子会话，公开指针、停止、替换、带回、保留与销毁受限', async t => {
  const { parent, actor, conversations, plugins, call, ask, restrict, faux } = await setup(t)
  restrict(parent, 'None')
  await assert.rejects(ask(), denied)
  assert.equal(faux.state.callCount, 0)
  restrict(parent, 'Admin')
  faux.setResponses([fauxAssistantMessage('Answer'), fauxAssistantMessage('Joined')])
  const child = (await ask()).btwConversationId!
  const pointer = () => plugins.invokeAction('core:plugins', 'doc', { pluginId: plugin, name: BTW_SESSION_DOC, conversationId: parent },
    { conversationId: actor }, { surface: 'run_action' }) as Promise<{ value: unknown }>
  restrict(child, 'None')
  assert.equal((await pointer()).value, null)
  for (const action of ['turns', 'stop', 'keep', 'dismiss', 'join']) await assert.rejects(call(action), denied)
  restrict(child, 'Viewer')
  assert.ok((await pointer()).value)
  assert.match(JSON.stringify(await call('turns')), /Answer/)
  for (const action of ['stop', 'keep', 'dismiss']) await assert.rejects(call(action), denied)
  await assert.rejects(ask(), denied)
  await assert.rejects(call('join', { dismiss: true }), denied)
  restrict(parent, 'Viewer')
  await assert.rejects(call('join', { conversationId: child }), denied)
  assert.equal(conversations.getConversation(parent).lastEntryId, 0)
  restrict(parent, 'Participant')
  await call('join', { conversationId: child })
  await conversations.waitForIdle(parent)
  assert.equal(conversations.getConversation(parent).completionSeq, 1)
  await call('keep')
  assert.equal(conversations.getConversation(child).ownedBy, 'human')
  assert.equal((await pointer()).value, null)
})

test('输入钩子撤销来源读取权时拒绝首轮并回滚，回收任务重启后保留创建者的权限上限', async t => {
  const { close, parent, ask, restrict, faux, conversations, plugins, dataDir } = await setup(t)
  let revoke = true
  await plugins.register({ id: 'test:revoke', definePlugin(ctx) {
    ctx.hook.onInput(({ input }) => { if (revoke && input.id.startsWith('btw:')) restrict(parent, 'None') })
  } })
  await assert.rejects(ask(), denied)
  assert.equal(faux.state.callCount, 0)
  assert.equal(conversations.listConversations({ tag: 'btw' }).length, 0)
  revoke = false
  restrict(parent, 'Admin')
  faux.setResponses([fauxAssistantMessage('Done')])
  const child = (await ask()).btwConversationId!
  await conversations.waitForIdle(child)
  await plugins.disable(plugin, { force: true })
  restrict(child, 'Viewer')
  await close()
  const next = await openMinimalRuntime([createProjectsPlugin(), createBtwPlugin()], { t, dataDir })
  await next.kernel.plugins.enable(plugin)
  assert.equal(next.kernel.conversations.getConversation(child).ownedBy, 'helmx')
  restrict(child, 'Admin')
  await next.kernel.plugins.disable(plugin, { force: true })
  await next.kernel.plugins.enable(plugin)
  assert.throws(() => next.kernel.conversations.getConversation(child), { code: 'not_found' })
})

test('临时问等待中撤销子会话读取权后不能通过结算事件取得答复', async t => {
  const { conversations, call, ask, restrict, faux } = await setup(t)
  const started = deferred(), release = deferred()
  faux.setResponses([async () => { started.resolve(); await release.promise; return fauxAssistantMessage('Hidden') }])
  const pending = ask()
  await started.promise
  const child = conversations.listConversations({ tag: 'btw' })[0]!.id
  restrict(child, 'None')
  const rejected = assert.rejects(pending, denied)
  release.resolve()
  await rejected
  await conversations.waitForIdle(child)
  restrict(child, 'Admin')
  await call('dismiss')
  assert.throws(() => conversations.getConversation(child), { code: 'not_found' })
})
