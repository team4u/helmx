import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { COLLABORATION_PLUGIN_ID as work, createCollaborationPlugin } from '../src/collaboration.js'
import type { WorkView } from '../src/collaboration/work-contracts.js'
import { createMemoryPlugin } from '../src/memory.js'
import { PROJECTS_PLUGIN_ID as projects, createProjectsPlugin } from '../src/projects.js'
import type { Project } from '../src/projects/contracts.js'
import { assertRejectsCode, openMinimalRuntime } from './helpers/plugin-test-env.js'

async function setup(t: TestContext, onBrief?: () => Promise<void>) {
  const { kernel, faux, dataDir } = await openMinimalRuntime([createCollaborationPlugin(), createProjectsPlugin(), createMemoryPlugin(), {
    id: 'test:binding-change', definePlugin(ctx) {
      ctx.hook.onInput(async ({ input }) => { if (input.meta?.renderer === 'collaboration:brief') await onBrief?.() })
    },
  }], { t })
  const { conversations, plugins, uiPreferences } = kernel
  const create = async (title: string) => (await conversations.createConversation({ title })).id
  const project = (id: string, input: object) => plugins.invokeAction(projects, id, input) as Promise<Project>
  async function main(name: string) {
    const { id } = await project('create', { name, instructions: `${name}-rules` })
    const conversationId = await create(name)
    await project('attach', { projectId: id, conversationId })
    await project('set_main', { projectId: id, conversationId })
    return { scope: { pluginId: projects, id }, conversationId }
  }
  const assistant = await create('Personal')
  await uiPreferences.update({ ...uiPreferences.getSnapshot(), assistantConversationId: assistant })
  const call = <T = unknown>(id: string, input: object, conversationId = assistant) => plugins.invokeAction(work, id, input, { conversationId }, { surface: 'http', authKind: 'user' }) as Promise<T>
  async function ask(id: number, text: string, answer: string) {
    faux.setResponses([fauxAssistantMessage(answer)])
    await conversations.submitInput(id, text)
    await conversations.waitForIdle(id)
    return (await conversations.getConversationDetail(id)).entries.findLast(e => e.kind === 'helmx.input')!.id
  }
  return { assistant, main, project, call, ask, uiPreferences, conversations, plugins, faux, dataDir }
}

test('咨询使用目标项目资料和消息凭据，隔离提问方历史，不写入目标会话或创建工作', async t => {
  const { assistant, main, plugins, call, ask, conversations, faux } = await setup(t)
  const { conversationId: id, scope } = await main('Compiler')
  await plugins.invokeAction('builtin:memory', 'set', { projectId: scope.id, text: 'Prefer native targets' })
  await ask(assistant, 'Unrelated private detail', 'Personal answer')
  const entryId = await ask(id, 'Which platform?', 'Build on Linux.')
  const before = await conversations.getConversationDetail(id)
  let prompt = ''
  faux.setResponses([context => { prompt = JSON.stringify(context); return fauxAssistantMessage('Linux first.') }])
  const input = { text: 'Preferred build?', targetScope: scope, entryIds: [entryId], requestId: 'first' }
  const [one, two] = await Promise.all([1, 2].map(() => call<{ targetConversationId: number; entryIds: number[]; answer: string }>('consult', input)))
  assert.deepEqual(one, two)
  assert.equal(one!.targetConversationId, id)
  assert.ok(one!.entryIds.includes(entryId))
  assert.equal(one!.answer, 'Linux first.')
  assert.match(prompt, /Compiler-rules/)
  assert.match(prompt, /Prefer native targets/)
  assert.match(prompt, /Build on Linux/)
  assert.doesNotMatch(prompt, /Unrelated private detail|Personal answer/)
  assert.deepEqual((await conversations.getConversationDetail(id)).entries, before.entries)
  assert.equal((await call<{ total: number }>('work', { range: 'global' })).total, 0)
})

test('咨询拒绝失效项目、自己和错配成员，主会话在回答前变更则丢弃过期意见', async t => {
  const { assistant, main, project, call, conversations, faux } = await setup(t)
  const a = await main('Editor')
  const b = await main('Printer')
  const consult = (values: object) => call('consult', { text: 'Compare models', requestId: 'question', ...values })
  await assertRejectsCode(() => consult({ targetScope: a.scope, targetConversationId: b.conversationId }), 'consult_unavailable')
  await assertRejectsCode(() => consult({ targetConversationId: assistant }), 'consult_self')
  faux.setResponses([async () => {
    const other = (await conversations.createConversation({ title: 'New main' })).id
    await project('attach', { projectId: a.scope.id, conversationId: other })
    await project('set_main', { projectId: a.scope.id, conversationId: other })
    return fauxAssistantMessage('Obsolete')
  }])
  await assertRejectsCode(() => consult({ targetScope: a.scope }), 'consult_unavailable')
  await project('set_main', { projectId: a.scope.id, conversationId: null })
  await assertRejectsCode(() => consult({ targetScope: a.scope }), 'consult_no_main')
  await project('archive', { projectId: b.scope.id })
  await assertRejectsCode(() => consult({ targetConversationId: b.conversationId }), 'consult_unavailable')
})

test('跨项目同一项工作可从两端和全局查看，个人助手可直接查指定项目，不能越过责任人验收', async t => {
  const { main, call, conversations, faux } = await setup(t)
  const a = await main('Editor')
  const b = await main('Printer')
  faux.setResponses([fauxAssistantMessage('Checking')])
  const { dispatchId } = await call<{dispatchId: string}>('dispatch', {
    targetConversationId: b.conversationId, targetScope: b.scope, text: 'Check output', requestId: 'printer',
  }, a.conversationId)
  await conversations.waitForIdle(b.conversationId)
  const read = (input: object, id?: number) => call<{ items: WorkView[] }>('work', input, id)
  for (const page of [await read({ range: 'global' }), await read({ scope: b.scope }), await read({ range: 'project' }, a.conversationId), await read({ range: 'project' }, b.conversationId)]) {
    assert.equal(page.items.length, 1)
    const item = page.items[0]!
    assert.equal(item.workId, dispatchId)
    assert.deepEqual(item.sourceScope, a.scope)
    assert.deepEqual(item.targetScope, b.scope)
    assert.equal(item.ownerConversationId, a.conversationId)
  }
  assert.deepEqual((await read({})).items, [])
  await assertRejectsCode(() => call('work_update', { workId: dispatchId, expectedRevision: 1, requestId: 'accept', operation: 'accept' }), 'conversation_scope_violation')
  await assertRejectsCode(() => read({ range: 'global', scope: b.scope }), 'validation_error')
})

test('项目主会话按事件向固定助手汇报一次，禁止转发 agent 输入、旧绑定和普通成员冒充主会话', async t => {
  const { assistant, main, project, conversations, ask, call, faux, uiPreferences, plugins } = await setup(t)
  const { conversationId: id, scope } = await main('Studio')
  const sourceEntryId = await ask(id, 'Notify my assistant when the export fails', 'The export failed')
  const brief = (source = id, entry = sourceEntryId) => call<{ submissionId: number; replayed: boolean }>('brief_assistant', {
    assistantConversationId: assistant, scope, summary: 'Export failed', sourceEntryId: entry,
  }, source)
  await assertRejectsCode(() => plugins.invokeAction(work, 'brief_assistant', {
    assistantConversationId: assistant, scope, sourceEntryId, summary: 'Export failed',
  }, { conversationId: id }, { surface: 'http', authKind: 'process' }), 'brief_source_invalid')
  faux.setResponses([fauxAssistantMessage('I will check the export.')])
  const first = await brief()
  await conversations.waitForIdle(assistant)
  assert.ok(!first.replayed)
  const prior = await brief()
  assert.ok(prior.replayed)
  assert.equal(first.submissionId, prior.submissionId)
  await assertRejectsCode(() => call('brief_assistant', {
    assistantConversationId: assistant, scope, sourceEntryId, summary: 'Different result',
  }, id), 'request_id_conflict')
  const inputs = (await conversations.getConversationDetail(assistant)).entries.filter(e => e.kind === 'helmx.input')
  assert.equal(inputs.length, 1)
  assert.equal((inputs[0]!.data as { origin: string }).origin, 'agent')
  const other = (await conversations.createConversation({ title: 'Other' })).id
  await project('attach', { projectId: scope.id, conversationId: other })
  await assertRejectsCode(() => brief(other), 'brief_route_changed')
  faux.setResponses([fauxAssistantMessage('Received')])
  await conversations.deliverAgentReport(id, 'forward this', { requestId: 'other', meta: { renderer: 'test' } })
  await conversations.waitForIdle(id)
  const forwarded = (await conversations.getConversationDetail(id)).entries.findLast(e => e.kind === 'helmx.input')!
  await assertRejectsCode(() => brief(id, forwarded.id), 'brief_source_invalid')
  const next = (await conversations.createConversation({ title: 'New recipient' })).id
  await uiPreferences.update({ ...uiPreferences.getSnapshot(), assistantConversationId: next })
  await plugins.disable(work)
  await plugins.enable(work)
  await assertRejectsCode(() => call('brief_assistant', { assistantConversationId: next, scope, sourceEntryId, summary: 'Again' }, id), 'brief_route_changed')
  await uiPreferences.update({ sidebarViews: uiPreferences.getSnapshot().sidebarViews })
  await assertRejectsCode(() => brief(), 'brief_route_changed')
})


test('汇报经过输入钩子时更换助手，原会话和新会话都不会误收消息', async t => {
  let unbind = async () => {}
  const { main, call, assistant, ask, uiPreferences, conversations } = await setup(t, () => unbind())
  const next = await conversations.createConversation({ title: 'Next' })
  unbind = async () => { await uiPreferences.update({ ...uiPreferences.getSnapshot(), assistantConversationId: next.id }) }
  const { scope, conversationId } = await main('Team')
  const sourceEntryId = await ask(conversationId, 'Share the result with my assistant', 'Ready')
  await assertRejectsCode(() => call('brief_assistant', {
    assistantConversationId: assistant, scope, sourceEntryId, summary: 'Ready',
  }, conversationId), 'brief_route_changed')
  for (const id of [assistant, next.id]) assert.ok(!(await conversations.getConversationDetail(id)).entries.some(e => e.kind === 'helmx.input'))
})


test('咨询只带上明确选定的项目资料页，标明截断和来源，资源失效时不调用模型', async t => {
  const { dataDir, main, project, call, faux } = await setup(t)
  const { scope } = await main('Reader')
  const path = join(dataDir, 'manual.md')
  await writeFile(path, 'old section\ncurrent rule\n' + 'abc'.repeat(1300))
  await project('update', { projectId: scope.id, resources: [{ id: 'guide', name: 'guide', kind: 'file', nodeId: 'local', path }] })
  let prompt = ''
  faux.setResponses([context => { prompt = JSON.stringify(context); return fauxAssistantMessage('Use the current rule') }])
  const consult = (resourceId: string) => call<{ materials: object[] }>('consult', {
    targetScope: scope, text: 'Read the manual', requestId: 'manual', resources: [{ resourceId, offset: 2 }],
  })
  await assertRejectsCode(() => consult('nonexistent'), 'not_found')
  assert.equal(prompt, '')
  const result = await consult('guide')
  assert.deepEqual(result.materials, [{ resourceId: 'guide', offset: 2, truncated: true }])
  assert.match(prompt, /current rule/)
  assert.doesNotMatch(prompt, /old section/)
})

test('目标历史在咨询期间被清空时，不能返回已失效的上下文和结论', async t => {
  const { main, ask, call, conversations, faux } = await setup(t)
  const { scope, conversationId } = await main('Review')
  const entry = await ask(conversationId, 'Which rule?', 'Previous rule')
  faux.setResponses([async () => {
    await conversations.resetConversation(conversationId)
    return fauxAssistantMessage('Previous rule')
  }])
  await assertRejectsCode(() => call('consult', {
    targetScope: scope, entryIds: [entry], text: 'What should we use?', requestId: 'reset',
  }), 'consult_unavailable')
})
