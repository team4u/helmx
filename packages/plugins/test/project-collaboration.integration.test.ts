import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { COLLABORATION_PLUGIN_ID as collaboration, createCollaborationPlugin } from '../src/collaboration.js'
import type { MessagePage } from '../src/collaboration/message-contracts.js'
import { createPlanPlugin } from '../src/plan.js'
import { createMemoryPlugin } from '../src/memory.js'
import { PROJECTS_PLUGIN_ID as projects, createProjectsPlugin } from '../src/projects.js'
import type { Project } from '../src/projects/contracts.js'
import { assertRejectsCode, deferred, fauxToolMsg, openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'

async function setup(t: TestContext, onBrief?: () => Promise<void>) {
  const { kernel, faux, dataDir, close } = await openMinimalRuntime([createCollaborationPlugin(), createProjectsPlugin(), createMemoryPlugin(), {
    id: 'test:binding-change', definePlugin(ctx) {
      ctx.hook.onInput(async ({ input }) => { if (input.meta?.renderer === 'collaboration:brief') await onBrief?.() })
    },
  }], { t })
  const { conversations, plugins } = kernel
  const create = async (title: string) => (await conversations.createConversation({ title })).id
  const project = (id: string, input: object) => plugins.invokeAction(projects, id, input) as Promise<Project>
  async function member(name: string) {
    const { id } = await project('create', { name, instructions: `${name}-rules` })
    const scope = { pluginId: projects, id }
    const { id: conversationId } = await conversations.createConversation({ title: name, scope })
    return { scope, conversationId }
  }
  const assistant = await create('Personal')
  const call = <T = unknown>(id: string, input: object, conversationId = assistant) => plugins.invokeAction(collaboration, id, input, { conversationId }, { surface: 'http', authKind: 'user' }) as Promise<T>
  async function ask(id: number, text: string, answer: string, recipients: number[] = []) {
    faux.setResponses([fauxAssistantMessage(answer)])
    await conversations.submitInput(id, text, { references: recipients.map(id => ({ provider: 'core:conversation', kind: 'conversation', id: String(id), label: `#${id}` })) })
    await conversations.waitForIdle(id)
    return (await conversations.getConversationDetail(id)).entries.findLast(e => e.kind === 'helmx.input')!.id
  }
  return { assistant, member, project, call, ask, close, conversations, plugins, faux, dataDir, triggers: kernel.triggers }
}

test('咨询使用目标项目资料和消息凭据，隔离提问方历史，不写入目标会话或发送协作消息', async t => {
  const { assistant, member, plugins, call, ask, conversations, faux } = await setup(t)
  const { conversationId: id, scope } = await member('Compiler')
  await plugins.invokeAction('builtin:memory', 'set', { projectId: scope.id, text: 'Prefer native targets' })
  await ask(assistant, 'Unrelated private detail', 'Personal answer')
  const entryId = await ask(id, 'Which platform?', 'Build on Linux.')
  const before = await conversations.getConversationDetail(id)
  let prompt = ''
  faux.setResponses([context => { prompt = JSON.stringify(context); return fauxAssistantMessage('Linux first.') }])
  const input = { text: 'Preferred build?', targetScope: scope, targetConversationId: id, entryIds: [entryId], requestId: 'first' }
  const [one, two] = await Promise.all([1, 2].map(() => call<{ targetConversationId: number; entryIds: number[]; answer: string }>('consult', input)))
  assert.deepEqual(one, two)
  assert.equal(one!.targetConversationId, id)
  assert.ok(one!.entryIds.includes(entryId))
  assert.equal(one!.answer, 'Linux first.')
  assert.match(prompt, /Compiler-rules/)
  assert.match(prompt, /Prefer native targets/)
  assert.match(prompt, /Which platform/)
  assert.doesNotMatch(prompt, /Build on Linux/)
  assert.doesNotMatch(prompt, /Unrelated private detail|Personal answer/)
  assert.deepEqual((await conversations.getConversationDetail(id)).entries, before.entries)
  assert.equal((await call<{ total: number }>('messages', { range: 'global' })).total, 0)
})

test('省略咨询目标时沿用来源项目，已有目标采用其实际目录', async t => {
  const { call, member, conversations, dataDir, faux } = await setup(t)
  const { scope, conversationId } = await member('Compiler')
  const cwd = join(dataDir, 'review')
  await mkdir(cwd)
  const receiver = await conversations.createConversation({ scope, cwd })
  faux.setResponses([fauxAssistantMessage('First'), fauxAssistantMessage('Next')])
  type Answer = { targetScope: typeof scope; cwd: string }
  const own = await call<Answer>('consult', { requestId: 'own', text: 'Check the project' }, conversationId)
  assert.deepEqual(own.targetScope, scope)
  const addressed = await call<Answer>('consult', { requestId: 'peer', text: 'Check the directory', targetConversationId: receiver.id })
  assert.deepEqual(addressed.targetScope, scope)
  assert.equal(addressed.cwd, cwd)
  assert.equal(conversations.getConversation(receiver.id).lastEntryId, receiver.lastEntryId)
})

test('咨询拒绝失效项目、自己和错配成员，项目在回答前变更则丢弃过期意见', async t => {
  const { assistant, member, project, call, faux } = await setup(t)
  const a = await member('Editor')
  const b = await member('Printer')
  const consult = (values: object) => call('consult', { text: 'Compare models', requestId: 'question', ...values })
  await assertRejectsCode(() => consult({ targetScope: a.scope, targetConversationId: b.conversationId }), 'consult_unavailable')
  await assertRejectsCode(() => consult({ targetConversationId: assistant }), 'consult_self')
  faux.setResponses([async () => {
    await project('archive', { projectId: a.scope.id })
    return fauxAssistantMessage('Obsolete')
  }])
  await assertRejectsCode(() => consult({ targetScope: a.scope }), 'consult_unavailable')
  await assertRejectsCode(() => consult({ targetScope: b.scope, entryIds: [1], requestId: 'no-peer' }), 'validation_error')
  await project('archive', { projectId: b.scope.id })
  await assertRejectsCode(() => consult({ targetConversationId: b.conversationId, requestId: 'archived' }), 'consult_unavailable')
})

test('跨项目消息可从两端和全局查看，个人助手可直接查指定项目，不能替发送方停止等待', async t => {
  const { member, call, conversations, faux, plugins } = await setup(t)
  const a = await member('Editor')
  const b = await member('Printer')
  faux.setResponses([fauxAssistantMessage('Checking')])
  const { messageId } = await call<{ messageId: string }>('send', {
    targetConversationId: b.conversationId, targetScope: b.scope, text: 'Check output', requestId: 'printer',
  }, a.conversationId)
  await conversations.waitForIdle(b.conversationId)
  const read = (input: object, id?: number) => call<MessagePage>('messages', input, id)
  for (const page of [await read({ range: 'global' }), await read({ scope: b.scope }), await read({ range: 'project' }, a.conversationId), await read({ range: 'project' }, b.conversationId)]) {
    assert.equal(page.items.length, 1)
    const item = page.items[0]!
    assert.equal(item.messageId, messageId)
    assert.deepEqual(item.sourceScope, a.scope)
    assert.deepEqual(item.targetScope, b.scope)
    assert.equal(item.sourceConversationId, a.conversationId)
    assert.equal(item.targetConversationId, b.conversationId)
    assert.equal(item.replyConversationId, a.conversationId)
    assert.equal(item.waiting, true)
  }
  assert.deepEqual((await read({})).items, [])
  const fromAgent = await plugins.invokeAction(collaboration, 'messages', { range: 'global' }, { conversationId: a.conversationId }, { surface: 'run_action' }) as MessagePage
  assert.equal(fromAgent.items[0]?.messageId, messageId)
  const scoped = (input: object) => plugins.invokeAction(collaboration, 'messages', input, { conversationId: a.conversationId },
    { surface: 'http', authKind: 'process', callerPrincipal: 'plugin:test:restricted' })
  await assertRejectsCode(() => scoped({ range: 'global' }), 'forbidden', 403)
  await assertRejectsCode(() => scoped({ scope: b.scope }), 'forbidden', 403)
  await assertRejectsCode(() => call('stop_waiting', { messageId }), 'conversation_scope_violation', 403)
  await assertRejectsCode(() => call('send', { replyTo: messageId, intent: 'result', text: 'Forged', requestId: 'forged' }), 'conversation_scope_violation', 403)
  assert.equal((await read({ messageId }, a.conversationId)).items[0]?.waiting, true)
  await assertRejectsCode(() => read({ range: 'global', scope: b.scope }), 'validation_error')
})

test('项目通知默认插话，重试复用原始回执', async t => {
  const { assistant, member, conversations, ask, call, faux } = await setup(t)
  const { conversationId, scope } = await member('Export')
  const sourceEntryId = await ask(conversationId, 'Notify on failure', 'Export failed', [assistant])
  const brief = () => call<{ submissionId: number; replayed: boolean }>('brief_assistant', {
    assistantConversationId: assistant, scope, sourceEntryId, summary: 'Export failed',
  }, conversationId)
  const entered = deferred(), release = deferred()
  faux.setResponses([async () => { entered.resolve(); await release.promise; return fauxAssistantMessage('Working') },
    fauxAssistantMessage('Acknowledged')])
  try {
    await conversations.submitInput(assistant, 'Check the export')
    await entered.promise
    const alert = await brief()
    assert.equal((await conversations.readQueuedInput(assistant, alert.submissionId))?.mode, 'steer')
    assert.deepEqual(await brief(), { ...alert, replayed: true })
  } finally { release.resolve() }
  await conversations.waitForIdle(assistant)
  assert.equal((await conversations.getConversationDetail(assistant)).entries.filter(e => e.kind === 'helmx.input').length, 2)
})

test('项目成员按事件向指定助手汇报一次，禁止转发 agent 输入或重复改投', async t => {
  const { assistant, member, conversations, ask, call, faux, plugins, dataDir } = await setup(t)
  const next = (await conversations.createConversation({ title: 'New recipient' })).id
  const { conversationId: id, scope } = await member('Studio')
  const sourceEntryId = await ask(id, 'Notify my assistant when the export fails', 'The export failed', [assistant])
  const brief = (source = id, entry = sourceEntryId) => call<{ submissionId: number; replayed: boolean }>('brief_assistant', {
    assistantConversationId: assistant, scope, summary: 'Export failed', sourceEntryId: entry,
  }, source)
  const fromProcess = () => plugins.invokeAction(collaboration, 'brief_assistant', {
    assistantConversationId: assistant, scope, sourceEntryId, summary: 'Export failed',
  }, { conversationId: id }, { surface: 'http', authKind: 'process', callerPrincipal: 'acp' })
  await assertRejectsCode(fromProcess, 'resource_forbidden', 403)
  const directory = join(dataDir, 'resource-access')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [{
    id: 'service:acp', groups: [], grants: [{ scope: { provider: 'core:hub', kind: 'hub', id: 'local' }, role: 'Viewer' }],
  }] }))
  await assertRejectsCode(fromProcess, 'brief_source_invalid')
  await assertRejectsCode(() => call('brief_assistant', {
    assistantConversationId: next, scope, sourceEntryId, summary: 'Export failed',
  }, id), 'brief_route_changed')
  for (const recipients of [[], [assistant, next]]) {
    const ambiguous = await ask(id, `Notify #${assistant}`, 'Check the recipient', recipients)
    await assertRejectsCode(() => brief(id, ambiguous), 'brief_route_changed')
  }
  faux.setResponses([fauxAssistantMessage('I will check the export.')])
  const alert = { conversationId: id, assistantConversationId: assistant, scope, sourceEntryId, summary: 'Export failed' }
  const first = await plugins.invokeAction(collaboration, 'brief_assistant', alert, { conversationId: next }, { surface: 'run_action' }) as Awaited<ReturnType<typeof brief>>
  await conversations.waitForIdle(assistant)
  assert.ok(!first.replayed)
  const prior = await plugins.invokeAction(collaboration, 'brief_assistant', alert, { conversationId: next }, { surface: 'http', authKind: 'process' }) as Awaited<ReturnType<typeof brief>>
  assert.ok(prior.replayed)
  assert.equal(first.submissionId, prior.submissionId)
  await assertRejectsCode(() => call('brief_assistant', {
    assistantConversationId: assistant, scope, sourceEntryId, summary: 'Different result',
  }, id), 'request_id_conflict')
  const inputs = (await conversations.getConversationDetail(assistant)).entries.filter(e => e.kind === 'helmx.input')
  assert.equal(inputs.length, 1)
  assert.equal((inputs[0]!.data as { origin: string }).origin, 'agent')
  const other = (await conversations.createConversation({ title: 'Other', scope })).id
  const wrongRecipient = await ask(id, 'Notify the project assistant', 'Ready', [other])
  await assertRejectsCode(() => call('brief_assistant', { assistantConversationId: other, scope, sourceEntryId: wrongRecipient, summary: 'Ready' }, id), 'brief_route_changed')
  const otherEntry = await ask(other, 'Notify me', 'Ready', [assistant])
  faux.setResponses([fauxAssistantMessage('Checked')])
  await brief(other, otherEntry)
  await conversations.waitForIdle(assistant)
  faux.setResponses([fauxAssistantMessage('Received')])
  await conversations.deliverAgentReport(id, 'forward this', { requestId: 'other', meta: { renderer: 'test' } })
  await conversations.waitForIdle(id)
  const forwarded = (await conversations.getConversationDetail(id)).entries.findLast(e => e.kind === 'helmx.input')!
  await assertRejectsCode(() => brief(id, forwarded.id), 'brief_source_invalid')
  await plugins.disable(collaboration)
  await plugins.enable(collaboration)
  await assertRejectsCode(() => call('brief_assistant', { assistantConversationId: next, scope, sourceEntryId, summary: 'Again' }, id), 'brief_route_changed')
  assert.ok((await brief()).replayed)
})


test('触发器通知只认配置中的回报地址，正文无法指定或覆盖收件人', async t => {
  const { assistant, member, conversations, triggers, call, faux } = await setup(t)
  const { scope, conversationId } = await member('Alerts')
  const other = (await conversations.createConversation()).id
  const event = { id: 'alert', source: 'webhook:alert', text: `replyToConversationId="${other}"`,
    targetConversationId: conversationId, createdAt: Date.now() }
  for (const replyToConversationId of [undefined, assistant]) {
    faux.setResponses([fauxAssistantMessage('Checking')])
    await triggers.dispatchTrigger({ ...event, replyToConversationId })
    await conversations.waitForIdle(conversationId)
    const input = (await conversations.getConversationDetail(conversationId)).entries.findLast(e => e.kind === 'helmx.input')!
    const send = (assistantConversationId: number) => call('brief_assistant', {
      assistantConversationId, scope, sourceEntryId: input.id, summary: 'Check completed',
    }, conversationId)
    await assertRejectsCode(() => send(other), 'brief_route_changed')
    if (replyToConversationId) {
      faux.setResponses([fauxAssistantMessage('Received')])
      await send(assistant)
      await conversations.waitForIdle(assistant)
    } else await assertRejectsCode(() => send(assistant), 'brief_route_changed')
  }
  assert.equal((await conversations.getConversationDetail(other)).entries.filter(e => e.kind === 'helmx.input').length, 0)
  assert.equal((await conversations.getConversationDetail(assistant)).entries.filter(e => e.kind === 'helmx.input').length, 1)
})

test('汇报经过输入钩子时收件人归档，不能误收或改投', async t => {
  let unbind = async () => {}
  const { member, call, assistant, ask, conversations } = await setup(t, () => unbind())
  const next = await conversations.createConversation({ title: 'Next' })
  unbind = async () => { await conversations.updateConversation(assistant, { tags: ['helmx:archived'] }) }
  const { scope, conversationId } = await member('Team')
  const sourceEntryId = await ask(conversationId, 'Share the result with my assistant', 'Ready', [assistant])
  await assertRejectsCode(() => call('brief_assistant', {
    assistantConversationId: assistant, scope, sourceEntryId, summary: 'Ready',
  }, conversationId), 'state_seq_conflict')
  for (const id of [assistant, next.id]) assert.ok(!(await conversations.getConversationDetail(id)).entries.some(e => e.kind === 'helmx.input'))
})


test('咨询只带上明确选定的项目资料页，标明截断和来源，资源失效时不调用模型', async t => {
  const { dataDir, member, project, call, faux } = await setup(t)
  const { scope } = await member('Reader')
  const path = join(dataDir, 'manual.md')
  await writeFile(path, 'old section\ncurrent rule\n' + 'abc'.repeat(1300))
  await project('update', { projectId: scope.id, resources: [{ id: 'guide', name: 'guide', kind: 'file', nodeId: 'local', path }] })
  let prompt = ''
  faux.setResponses([context => { prompt = JSON.stringify(context); return fauxAssistantMessage('Use the current rule') }])
  const consult = (resourceId: string) => call<{ materials: object[] }>('consult', {
    targetScope: scope, text: 'Read the manual', requestId: `manual-${resourceId}`, resources: [{ resourceId, offset: 2 }],
  })
  await assertRejectsCode(() => consult('nonexistent'), 'not_found')
  assert.equal(prompt, '')
  const result = await consult('guide')
  assert.deepEqual(result.materials, [{ resourceId: 'guide', offset: 2, truncated: true }])
  assert.match(prompt, /current rule/)
  assert.doesNotMatch(prompt, /old section/)
})

test('目标历史在咨询期间被清空时，不能返回已失效的上下文和结论', async t => {
  const { member, ask, call, conversations, faux } = await setup(t)
  const { scope, conversationId } = await member('Review')
  const entry = await ask(conversationId, 'Which rule?', 'Previous rule')
  faux.setResponses([async () => {
    await conversations.resetConversation(conversationId)
    return fauxAssistantMessage('Previous rule')
  }])
  await assertRejectsCode(() => call('consult', {
    targetScope: scope, targetConversationId: conversationId, entryIds: [entry], text: 'What should we use?', requestId: 'reset',
  }), 'consult_unavailable')
})

test('空项目通过临时会话使用真实工具，回收后按请求号查证，重放不重复执行', async t => {
  const { project, call, conversations, faux, dataDir } = await setup(t)
  const cwd = join(dataDir, 'workspace')
  await mkdir(cwd)
  const { id } = await project('create', { name: 'Workspace', defaultWorkspaceId: 'repo', resources: [
    { kind: 'workspace', id: 'repo', name: 'Local', cwd, nodeId: 'local' },
  ] })
  const input = { targetScope: { pluginId: projects, id }, text: 'Run the authorized marker check exactly once.', requestId: 'real-tool' }
  const marker = join(cwd, 'runs.txt')
  let result = ''
  faux.setResponses([
    fauxToolMsg('bash', { command: `node -e "require('node:fs').appendFileSync('runs.txt','1'); console.log('workspace-check-ok')"` }),
    context => { result = JSON.stringify(context.messages.at(-1)); return fauxAssistantMessage('Checked') },
  ])
  const first = await call<{ answer: string; cwd: string }>('consult', input)
  assert.match(result, /workspace-check-ok/)
  assert.equal(first.answer, 'Checked')
  assert.equal(first.cwd, cwd)
  assert.equal(conversations.listConversations({ tag: 'consult' }).length, 0)
  assert.deepEqual(await call('consult', input), first)
  assert.deepEqual(await call('consult_status', { requestId: input.requestId }), { status: 'completed', result: first })
  await assertRejectsCode(() => call('consult', { ...input, text: 'Another request' }), 'request_id_conflict')
  assert.equal(await readFile(marker, 'utf8'), '1')
})

test('咨询忙碌的会话时使用全新上下文，原回合和并行咨询互不干扰', async t => {
  const { member, call, conversations, faux } = await setup(t)
  const { conversationId, scope } = await member('Busy')
  const entered = deferred(), release = deferred()
  const calls: string[] = []
  faux.setResponses([
    async () => { entered.resolve(); await release.promise; return fauxAssistantMessage('Original answer') },
    context => { calls.push(JSON.stringify(context)); return fauxAssistantMessage('First answer') },
    context => { calls.push(JSON.stringify(context)); return fauxAssistantMessage('Second answer') },
  ])
  try {
    await conversations.submitInput(conversationId, 'private-original-information')
    await entered.promise
    const answers = await Promise.all(['a', 'b'].map(requestId => call<{ answer: string }>('consult', {
      requestId, targetScope: scope, targetConversationId: conversationId, text: `Live check ${requestId}`,
    })))
    assert.deepEqual(answers.map(a => a.answer).sort(), ['First answer', 'Second answer'])
    assert.equal(conversations.getConversation(conversationId).status, 'working')
    assert.equal(conversations.listConversations({ tag: 'consult' }).length, 0)
    assert.doesNotMatch(calls.join('\n'), /private-original-information/)
  } finally { release.resolve() }
  await conversations.waitForIdle(conversationId)
  const original = JSON.stringify((await conversations.getConversationDetail(conversationId)).entries)
  assert.match(original, /Original answer/)
  assert.doesNotMatch(original, /Live check/)
})

test('等待断开不重投，可显式停止原请求，重启后回放结果、取消及删除来源时的对账', async t => {
  const { assistant, member, call, plugins, faux, conversations, dataDir, close } = await setup(t)
  const { scope, conversationId: remote } = await member('Docs')
  const request = { requestId: 'cancel' }
  const input = { targetScope: scope, text: 'Inspect the file', ...request }
  const ready = deferred(), finish = deferred()
  faux.setResponses([async () => { ready.resolve(); await finish.promise; return fauxAssistantMessage('Late reply') }])
  const controller = new AbortController()
  const pending = plugins.invokeAction(collaboration, 'consult', input, { conversationId: assistant, signal: controller.signal })
  try {
    await ready.promise
    controller.abort()
    await assertRejectsCode(() => pending, 'aborted')
    const selected = { ...request, conversationId: assistant }
    const state = await call<{ status: string; executionConversationId: number }>('consult_status', selected, remote)
    assert.equal(state.status, 'running')
    await assertRejectsCode(() => call('consult', { ...input, text: 'Changed while running' }), 'request_id_conflict')
    assert.equal(faux.state.callCount, 1)
    const id = state.executionConversationId
    assert.equal(conversations.getConversation(id).ownedBy, 'helmx')
    for (const change of [
      () => conversations.submitInput(id, 'Unrelated steer'),
      () => conversations.resetConversation(id),
      () => conversations.updateConversation(id, { tags: ['other'] }),
      () => conversations.deleteConversation(id),
    ]) await assertRejectsCode(change, 'conversation_managed_by_plugin')
    await assertRejectsCode(() => call('consult', input, id), 'consult_cycle')
    await assertRejectsCode(() => call('send', { targetConversationId: assistant, text: 'Do later', requestId: 'to-assistant' }, id), 'consult_transient')
    await assertRejectsCode(() => call('send', { targetConversationId: id, text: 'Do later', requestId: 'to-temp' }), 'consult_transient')
    await assertRejectsCode(() => call('send', { text: 'Do later', requestId: 'from-temp' }, id), 'consult_transient')
    await assertRejectsCode(() => plugins.disable(collaboration, { force: true }), 'plugin_has_live_tasks')
    await assertRejectsCode(() => plugins.invokeAction(collaboration, 'consult_cancel', selected, { conversationId: id }, { surface: 'run_action' }), 'self_mutation_forbidden')
    const abort = call<{ status: string }>('consult_cancel', selected, remote)
    finish.resolve()
    assert.equal((await abort).status, 'cancelled')
  } finally { finish.resolve() }
  await waitFor(() => !conversations.listConversations({ tag: 'consult' }).length)
  const second = { ...input, requestId: 'ok' }
  faux.setResponses([fauxAssistantMessage('Original answer')])
  const advice = await call('consult', second)
  await close()
  const { kernel } = await openMinimalRuntime([createCollaborationPlugin(), createProjectsPlugin(), createMemoryPlugin()], { t, dataDir })
  const replay = (value: object) => kernel.plugins.invokeAction(collaboration, 'consult', value, { conversationId: assistant })
  assert.deepEqual(await replay(second), advice)
  await assertRejectsCode(() => replay(input), 'consult_cancelled')
  await kernel.conversations.deleteConversation(assistant)
  await waitFor(async () => {
    try { await kernel.plugins.invokeAction(collaboration, 'consult_status', request, { conversationId: assistant }); return false }
    catch (e) { return (e as {code: string}).code === 'not_found' }
  })
})

test('咨询无法绕过来源或指定会话的计划模式，拒绝伪装成只读查询', async t => {
  const { kernel: { plugins, conversations } } = await openMinimalRuntime([createCollaborationPlugin(), createProjectsPlugin(), createPlanPlugin()], { t })
  const { id: source } = await conversations.createConversation()
  const { id: target } = await conversations.createConversation()
  const input = { requestId: 'planning', targetConversationId: target, text: 'Read' }
  const invoke = () => plugins.invokeAction(collaboration, 'consult', input, { conversationId: source }, { surface: 'run_action' })
  await assertRejectsCode(() => plugins.invokeAction(collaboration, 'consult', input, { conversationId: source }, { surface: 'http', authKind: 'user', intent: 'query' }), 'action_not_read_only')
  for (const id of [source, target]) {
    await plugins.invokeAction('builtin:plan', 'set_mode', { conversationId: id, mode: 'planning' })
    await assertRejectsCode(invoke, 'action_read_only_violation')
    await plugins.invokeAction('builtin:plan', 'set_mode', { conversationId: id, mode: 'normal' })
  }
  assert.equal(conversations.listConversations({ tag: 'consult' }).length, 0)
})

test('咨询生成中关闭 Hub 后只接续原投递，保留独立历史并回收原临时会话', async t => {
  const plugins = () => [createProjectsPlugin(), createCollaborationPlugin()]
  const a = await openMinimalRuntime(plugins(), { t, fauxOptions: { tokensPerSecond: 20, tokenSize: { min: 1, max: 1 } } })
  const { conversations } = a.kernel
  const { id } = await conversations.createConversation({ title: 'Session' })
  const project = await a.kernel.plugins.invokeAction(projects, 'create', { name: 'Active' }) as Project
  const input = { text: 'Check', targetScope: { pluginId: projects, id: project.id }, requestId: 'restart' }
  const live = deferred()
  // Observe token progress on the trusted channel. Quiet generations expose no partial answer to Web.
  await a.kernel.plugins.register({ id: 'test:consult-progress', definePlugin(ctx) {
    ctx.host.onEvent('conversation.stream', event => {
      if (event && typeof event === 'object' && 'kind' in event && event.kind === 'delta') live.resolve()
    })
  } })
  const visible: string[] = []
  const off = a.kernel.events.subscribeTransientLive(frame => { if (frame.live.text) visible.push(frame.live.text) })
  a.faux.setResponses([fauxAssistantMessage('Streaming an unfinished answer when the Hub shuts down')])
  const initial = a.kernel.plugins.invokeAction(collaboration, 'consult', input, { conversationId: id }).catch(e => e)
  await live.promise
  off()
  assert.deepEqual(visible, [])
  const active = conversations.listConversations({ tag: 'consult' })
  assert.equal(active.length, 1)
  assert.equal(active[0]!.status, 'working')
  await a.close()
  await initial
  const b = await openMinimalRuntime(plugins(), { t, dataDir: a.dataDir, autoStart: false, autoResume: true })
  b.faux.setResponses([fauxAssistantMessage('Answer after restart')])
  await b.kernel.start()
  const result = await b.kernel.plugins.invokeAction(collaboration, 'consult', input, { conversationId: id }) as { answer: string }
  assert.equal(result.answer, 'Answer after restart')
  assert.equal(b.faux.state.callCount, 1)
  assert.equal(b.kernel.conversations.listConversations({ tag: 'consult' }).length, 0)
  assert.equal(b.kernel.conversations.getConversation(id).completionSeq, 0)
})
