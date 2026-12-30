import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, vi } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createHubHandler } from '@helmx/hub-http'
import { conversationResource, HELMX_SEARCH_CAPABILITY_ID, type PluginSearchProvider, type ResourceRef } from '@helmx/protocol'
import { createTriggersPlugin, TRIGGERS_PLUGIN_ID as provider } from '../src/triggers.js'
import { createCronScheduler, type CronRuntime } from '../src/triggers/cron.js'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID } from '../src/projects.js'
import { FakeClock, openMinimalRuntime, useTempDir } from './helpers/plugin-test-env.js'

const trigger = (kind: 'cron' | 'webhook', id: string) => ({ provider, kind, id })
const hub = { provider: 'core:hub', kind: 'hub', id: 'local' }
const denied = { code: 'resource_forbidden', status: 403 }
const job = { schedule: '0 9 * * *', text: 'run', enabled: false }

function policy(dataDir: string, subject: string, ...entries: [ResourceRef, string][]) {
  const dir = join(dataDir, 'resource-access')
  mkdirSync(dir, { recursive: true })
  const grants = entries.map(([scope, role]) => ({ scope, role }))
  writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [{ id: subject, groups: [], grants }] }))
}

test('真实策略逐实例过滤清单、搜索和多标签运行汇总，写、删除与手动运行分别授权', async t => {
  const { kernel, dataDir } = await openMinimalRuntime([createTriggersPlugin()], { t })
  const host = kernel.plugins
  const call = (action: string, input: object = {}) => host.invokeAction(provider, action, input)
  const caller = await kernel.conversations.createConversation({})
  const asAgent = <T>(run: () => T) => host.withInvocation({ surface: 'run_action' }, caller.id, run)
  const subject = `agent:${caller.id}`
  const visible = await kernel.conversations.createConversation({ tags: ['cron:allowed', 'webhook:allowed', 'cron:other'] })
  const hidden = await kernel.conversations.createConversation({ tags: ['cron:allowed'] })
  const list = async () => asAgent(async () => [await call('cron_list'), await call('webhook_list'), await call('run_summaries')])
  for (const id of ['allowed', 'other']) {
    await call('cron_create', { id, ...job })
    await call('webhook_create', { id, secret: `private-secret-${id}` })
  }
  await call('cron_create', { id: 'hidden-target', ...job, targetConversationId: hidden.id })
  const cron = trigger('cron', 'allowed')
  const hook = trigger('webhook', 'allowed')
  policy(dataDir, subject, [cron, 'Viewer'], [hook, 'Editor'], [trigger('cron', 'hidden-target'), 'Viewer'], [conversationResource(visible.id), 'Viewer'])
  const result = await list()
  assert.partialDeepStrictEqual(result, [{ jobs: [{ id: 'allowed' }] }, { webhooks: [{ id: 'allowed' }] }, {
    summaries: [{ tag: 'cron:allowed', latest: { id: visible.id } }, { tag: 'webhook:allowed', latest: { id: visible.id } }],
  }])
  assert.doesNotMatch(JSON.stringify(result), /other|hidden-target|delegation|subjects|private-secret/)
  const docs = host.listPublicDocs().filter(doc => doc.pluginId === provider)
  assert.deepEqual(docs.map(doc => doc.name).sort(), ['crons_revision', 'webhooks_revision'])
  assert.ok(docs.every(doc => typeof doc.value === 'number'))
  const search = host.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID).find(p => p.pluginId === provider)!.impl
  const signal = new AbortController().signal
  const input = { conversationId: caller.id, limit: 10, surface: { kind: 'screen' as const, pluginId: provider, screenId: 'manager' } }
  assert.deepEqual((await search.suggest!(input, signal)).map(row => row.id).sort(), ['cron:allowed', 'webhook:allowed'])
  assert.deepEqual(await search.search({ ...input, query: 'other' }, signal), [])
  for (const [action, args] of [
    ['cron_create', { ...job, id: 'forbidden' }], ['cron_update', { id: 'allowed', description: 'no' }],
    ['cron_trigger', { id: 'allowed' }], ['webhook_delete', { id: 'allowed' }],
    ['webhook_update', { id: 'allowed', targetConversationId: hidden.id }],
  ] as const) await assert.rejects(asAgent(() => call(action, args)), denied)
  await asAgent(() => call('webhook_update', { id: 'allowed', description: 'yes' }))
  policy(dataDir, subject)
  assert.deepEqual(await list(), [{ jobs: [] }, { webhooks: [] }, { summaries: [] }])
  await assert.rejects(asAgent(() => host.disable(provider)), (err: Error & { code: string }) => {
    assert.equal(err.code, 'plugin_in_use')
    assert.doesNotMatch(JSON.stringify(err), /other|allowed/)
    return true
  })
  writeFileSync(join(dataDir, 'resource-access', 'policy.json'), '{')
  await assert.rejects(list(), { code: 'config_corrupt' })
  policy(dataDir, subject, [cron, 'Admin'])
  await asAgent(() => call('cron_delete', { id: 'allowed' }))
})

test('重启后验签和手动触发继续受创建者、收件项目、执行 Agent 和回报地址限制，撤权失败不占用去重键', async t => {
  const dataDir = useTempDir(t, 'tr-access-')
  const open = () => openMinimalRuntime([createProjectsPlugin(), createTriggersPlugin()], { t, dataDir })
  const initial = await open()
  const host = initial.kernel.plugins
  const { id: projectId } = await host.invokeAction(PROJECTS_PLUGIN_ID, 'create', { name: 'Destination' }) as { id: string }
  const project = { provider: PROJECTS_PLUGIN_ID, kind: 'project', id: projectId }
  const creator = await initial.kernel.conversations.createConversation({})
  const receiver = await initial.kernel.conversations.createConversation({ scope: { pluginId: PROJECTS_PLUGIN_ID, id: projectId } })
  const reply = await initial.kernel.conversations.createConversation({})
  const target = { targetConversationId: receiver.id, replyToConversationId: reply.id }
  const id = 'incoming'
  const owner = `agent:${creator.id}`
  const secret = 'signed-event-secret'
  const create = (action: string, input: object) => host.invokeAction(provider, action, input, { conversationId: creator.id }, { surface: 'run_action' })
  await create('cron_create', { ...job, ...target, id })
  await create('webhook_create', { ...target, id, secret })
  for (const kind of ['cron', 'webhook']) await host.invokeAction(provider, `${kind}_update`, { id, description: 'edited by owner' })
  await initial.close()
  policy(dataDir, owner)
  const { kernel, faux } = await open()
  const handle = createHubHandler(kernel)
  const body = 'signed event', timestamp = String(Math.floor(Date.now() / 1000)), delivery = 'once'
  const signature = createHmac('sha256', secret).update(`${timestamp}.${delivery}.${body}`).digest('hex')
  const post = () => handle(new Request(`http://hub/api/plugins/builtin%3Atriggers/routes/webhook/${id}`, {
    method: 'POST', body, headers: { 'x-helmx-signature': `sha256=${signature}`, 'x-helmx-timestamp': timestamp, 'x-helmx-delivery-id': delivery },
  }))
  const manual = () => kernel.plugins.invokeAction(provider, 'cron_trigger', { id })
  const blocked = async () => {
    await assert.rejects(manual(), denied)
    const response = await post()
    assert.equal(response.status, 403)
    assert.doesNotMatch(await response.text(), /agent:|subjects|principal|delegation/)
  }
  await blocked()
  policy(dataDir, owner, [hub, 'Admin'], [trigger('cron', id), 'Viewer'], [trigger('webhook', id), 'Viewer'])
  await blocked()
  for (const ref of [project, conversationResource(reply.id), conversationResource(receiver.id)]) {
    policy(dataDir, owner, [hub, 'Admin'], [ref, 'Viewer'])
    await blocked()
  }
  policy(dataDir, `agent:${receiver.id}`, [hub, 'Admin'], [project, 'Viewer'])
  await blocked()
  policy(dataDir, owner, [hub, 'Admin'])
  faux.setResponses([fauxAssistantMessage('received')])
  assert.equal((await post()).status, 202)
  await kernel.conversations.waitForIdle(receiver.id)
  assert.equal((await post()).status, 202)
  const detail = await kernel.conversations.getConversationDetail(receiver.id)
  assert.equal(detail.entries.filter(e => e.kind === 'helmx.input').length, 1)
})

test('动态选择的专用会话在创建后核验目标执行权，撤权不切换到新会话', async t => {
  const { kernel, dataDir, faux } = await openMinimalRuntime([createTriggersPlugin()], { t })
  const id = 'dedicated'
  const manual = () => kernel.plugins.invokeAction(provider, 'cron_trigger', { id })
  await kernel.plugins.invokeAction(provider, 'cron_create', { ...job, id, mode: 'dedicated' })
  const stop = kernel.events.subscribe(({ event }) => {
    if (event.type === 'conversation.upsert' && 'conversation' in event && event.conversation.tags.includes(`cron:${id}`)) {
      policy(dataDir, `agent:${event.conversation.id}`)
    }
  })
  await assert.rejects(manual(), denied)
  stop()
  const [target] = kernel.conversations.listConversations({ tag: `cron:${id}` })
  assert.ok(target)
  await assert.rejects(manual(), denied)
  assert.equal(kernel.conversations.listConversations({ tag: `cron:${id}` }).length, 1)
  assert.ok(!(await kernel.conversations.getConversationDetail(target.id)).entries.some(e => e.kind === 'helmx.input'))
  policy(dataDir, `agent:${target.id}`, [hub, 'Admin'])
  faux.setResponses([fauxAssistantMessage('received')])
  assert.deepEqual(await manual(), { triggered: true, conversationId: target.id })
  await kernel.conversations.waitForIdle(target.id)
})

test('定时补跑按持久委托复核，重新授权取白名单交集，claim 落盘期间撤权阻止派发', async t => {
  const dataDir = useTempDir(t, 'tr-clock-')
  const start = Date.UTC(2026, 0, 1)
  const id = 'timer'
  const ref = trigger('cron', id)
  const calls: string[] = []
  const open = async (now: number) => {
    const clock = new FakeClock(now)
    let runtime!: CronRuntime
    const app = await openMinimalRuntime([{ id: provider, definePlugin(ctx) {
      runtime = createCronScheduler(ctx, { dispatchTrigger: async event => {
        calls.push(event.id)
        assert.deepEqual(ctx.host.captureDelegation().allowActions, [])
        await assert.rejects(ctx.host.invokeAction(provider, 'cron_list', {}), { code: 'process_token_action_forbidden' })
        return { conversationId: 1 }
      } }, clock.api)
    } }], { t, dataDir })
    return { ...app, runtime, advance: async (ms: number) => { await clock.advance(ms); await runtime.settle() } }
  }
  const first = await open(start)
  const caller = { surface: 'plugin' as const, callerPluginId: 'test:creator', allowActions: [`${provider}.cron_create`] }
  await first.kernel.plugins.invokeAction(provider, 'cron_create', { id, schedule: '* * * * *', text: 'sample', catchUp: true }, {}, caller)
  await first.kernel.plugins.invokeAction(provider, 'cron_update', { id, text: 'updated' }, {}, {
    surface: 'plugin', callerPluginId: 'test:editor', allowActions: [`${provider}.cron_update`, `${provider}.cron_list`],
  })
  await first.close()
  policy(dataDir, 'plugin:test:creator', [ref, 'Viewer'])
  const second = await open(start + 120_000)
  await second.advance(0)
  assert.equal(calls.length, 0)
  assert.match(second.runtime.getJob(id)?.lastError ?? '', /denied/)
  policy(dataDir, 'plugin:test:editor', [ref, 'Viewer'])
  await second.advance(60_000)
  assert.equal(calls.length, 0)
  policy(dataDir, 'plugin:test:editor', [ref, 'Participant'])
  const docs = second.kernel.documentStore
  const flush = docs.flush.bind(docs)
  vi.spyOn(docs, 'flush').mockImplementationOnce(async () => {
    await flush()
    policy(dataDir, 'plugin:test:editor', [ref, 'None'])
  })
  await second.advance(60_000)
  assert.equal(calls.length, 0)
  policy(dataDir, 'plugin:test:editor', [ref, 'Participant'])
  await second.advance(60_000)
  assert.deepEqual(calls, [`cron:${id}:${start + 300_000}`])
  assert.equal(second.runtime.getJob(id)?.lastError, undefined)
  const key = `${provider}:crons`
  const stored = docs.get<{ jobs: { delegation?: unknown }[] }>(key, { jobs: [] })
  delete stored.jobs[0]!.delegation
  docs.set(key, stored)
  await assert.rejects(second.kernel.plugins.invokeAction(provider, 'cron_trigger', { id }), denied)
  await second.advance(60_000)
  assert.equal(calls.length, 1)
  assert.match(second.runtime.getJob(id)?.lastError ?? '', /delegation/)
})
