import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, isJsonObject, type ConversationInput, type ConversationTrackingDoc, type ExternalAgentContextCapability, type PluginContextResolver } from '@helmx/protocol'
import { COLLABORATION_PLUGIN_ID as work, createCollaborationPlugin, type CollaborationRevision } from '../src/collaboration.js'
import type { ConversationActivity } from '../src/collaboration/activity.js'
import type { ConversationArtifactPage } from '../src/collaboration/artifacts.js'
import type { DispatchIdentity, DispatchList, ReportOutput } from '../src/collaboration/dispatch-actions.js'
import type { DiscussionDestination } from '../src/collaboration/discussion.js'
import { TRACKING_DOC } from '../src/collaboration/tracking.js'
import { createMemoryPlugin } from '../src/memory.js'
import { PROJECTS_PLUGIN_ID as projects, createProjectsPlugin } from '../src/projects.js'
import type { Project } from '../src/projects/contracts.js'
import { assertRejectsCode, deferred, fauxToolMsg, openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'

async function fixture(t: TestContext) {
  const { kernel, faux } = await openMinimalRuntime([createCollaborationPlugin(), createProjectsPlugin(), createMemoryPlugin()], { t })
  const { conversations, plugins } = kernel
  const project = <T = Project>(action: string, input: object) => plugins.invokeAction(projects, action, input) as Promise<T>
  const call = <T = unknown>(action: string, input: object, conversationId?: number) => plugins.invokeAction(work, action, input, { conversationId }) as Promise<T>
  const { id: source } = await conversations.createConversation({ title: 'Source' })
  const { id: target } = await conversations.createConversation({ title: 'Target' })
  const follow = (id: number) => plugins.getPublicSessionDoc(work, 'tracking', id).value
  const dispatch = async () => {
    let prompt = ''
    faux.setResponses([ctx => { prompt = JSON.stringify(ctx); return fauxAssistantMessage('Received.') }])
    const request = await call<DispatchIdentity>('dispatch', { targetConversationId: target, text: 'Inspect build settings.', requestId: 'check' }, source)
    await conversations.waitForIdle(target)
    assert.equal(conversations.getConversation(target).status, 'done')
    return { request, prompt }
  }
  const report = async (dispatchId: string) => {
    faux.setResponses([fauxAssistantMessage('Acknowledged.')])
    const receipt = await call<ReportOutput>('report', { revision: 1, dispatchId, summary: 'Checked settings.', kind: 'result', requestId: 'done' }, target)
    assert.equal(receipt.delivery, 'delivered')
    assert.equal(receipt.recipientConversationId, source)
    await conversations.waitForIdle(source)
    await call('work_update', { workId:dispatchId,reportId:receipt.reportId,operation:'accept',requestId:'accept',expectedRevision:1 },source)
  }
  return { kernel, conversations, plugins, faux, source, target, project, call, follow, dispatch, report }
}

test('同一用户输入中重复登记只保留一项，原请求号可重试，新输入仍可发起相同工作', async t => {
  const { conversations, faux, call, source } = await fixture(t)
  const create = (requestId: string) => fauxToolMsg('run_action', {
    actionId: `${work}.work_create`, input: { title: '构建', text: '稍后核对结果', requestId },
  })
  const records = () => call<DispatchList>('dispatches', {}, source)
  faux.setResponses([create('first'), create('first'), create('retry'), fauxAssistantMessage('已登记')])
  await conversations.submitInput(source, '稍后核对结果')
  await conversations.waitForIdle(source)
  const page = await records()
  assert.equal(page.total, 1)
  const results = (await conversations.getConversationDetail(source)).entries.filter(e => e.kind === 'pi.tool-result')
  assert.deepEqual(results.map(e => !!(e.model?.[0] as { isError?: boolean }).isError), [false, false, true])
  assert.ok(JSON.stringify(results[2]).includes(page.dispatches[0]!.dispatchId))
  faux.setResponses([create('again'), fauxAssistantMessage('已登记')])
  await conversations.submitInput(source, '再安排一份')
  await conversations.waitForIdle(source)
  assert.equal((await records()).total, 2)
})

test('同一输入换请求号重复派给忙碌的会话，只排队一次且不等待对方完成', async t => {
  const { source, target, faux, conversations, call } = await fixture(t)
  const entered = deferred(), release = deferred()
  const delegate = (requestId: string) => fauxToolMsg('collaboration_dispatch', {
    targetConversationId: target, text: '核对构建结果', requestId,
  })
  faux.setResponses([
    async () => { entered.resolve(); await release.promise; return fauxAssistantMessage('原工作结束') },
    delegate('send'), delegate('retry'), fauxAssistantMessage('已排队'), fauxAssistantMessage('已收到'),
  ])
  try {
    await conversations.submitInput(target, '原工作')
    await entered.promise
    await conversations.submitInput(source, '交给构建会话核对')
    await conversations.waitForIdle(source)
    assert.equal((await call<DispatchList>('dispatches', {}, source)).total, 1)
    assert.equal(conversations.getConversation(target).status, 'working')
    const rows = (await conversations.getConversationDetail(source)).entries.filter(e => e.kind === 'pi.tool-result')
    assert.equal(rows.length, 2)
    assert.match(JSON.stringify(rows[1]), /work_already_registered|already has work/)
  } finally { release.resolve() }
  await conversations.waitForIdle(target)
  const entries = (await conversations.getConversationDetail(target)).entries
  assert.equal(entries.filter(e => e.kind === 'helmx.input' && (e.data as ConversationInput).origin === 'agent').length, 1)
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
  const reference = { provider: 'test:brief', id: 'spec', label: 'Specification' }
  const { kernel: { conversations, plugins }, faux } = await openMinimalRuntime([createCollaborationPlugin(), {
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
  const dispatch = () => plugins.invokeAction(work, 'dispatch', request, { conversationId: source.id }) as Promise<DispatchIdentity>
  const result = await dispatch()
  const id = result.targetConversationId
  await conversations.waitForIdle(id)
  await waitFor(() => !conversations.getConversation(id).runtimeModelOverride)
  assert.deepEqual(turns, [['faux/faux-2', 'high']])
  const target = conversations.getConversation(id)
  assert.deepEqual([target.model, target.thinkingLevel], ['faux/faux-1', 'low'])
  assert.match(prompt, /Resolved specification/)
  assert.deepEqual(await dispatch(), result)
  const inputs = (await conversations.getConversationDetail(id)).entries.filter(e => e.kind === 'helmx.input')
  assert.equal(inputs.length, 1)
  const input = inputs[0]!.data as ConversationInput
  assert.equal(input.origin, 'agent')
  assert.equal(input.meta?.dispatchId, result.dispatchId)
  assert.deepEqual(input.references, [reference])
  const copy = await conversations.readAuthorizedArtifact(id, input.attachments![0]!.id)
  assert.notEqual(copy.metadata.id, file.id)
  assert.equal(copy.metadata.conversationId, id)
  assert.equal(new TextDecoder().decode(copy.bytes), 'instructions')
})

test('discussion and delegation distinguish an independent source from a moved or hidden member', async t => {
  const { plugins, project, call, source } = await fixture(t)
  const { id } = await project('create', { name: 'Alpha' })
  const expectedScope = { pluginId: projects, id }
  const discussion = { conversationId: source, suggestions: [{ title: 'Review', draft: 'Check it' }] }
  const suggest = (scope: typeof expectedScope | null) => call<DiscussionDestination>('suggest_discussion', { ...discussion, expectedScope: scope }, source)
  assert.equal((await suggest(null)).scope, null)
  await project('attach', { projectId: id, conversationId: source })
  await assertRejectsCode(() => suggest(null), 'discussion_source_changed', 409)
  assert.deepEqual((await suggest(expectedScope)).scope, expectedScope)
  const other = await project('create', { name: 'Beta' })
  await project('attach', { projectId: other.id, fromProjectId: id, conversationId: source })
  await assertRejectsCode(() => suggest(expectedScope), 'discussion_source_changed', 409)
  const delegate = (scope: typeof expectedScope | null) => call('dispatch', { text: 'Check it', expectedScope: scope }, source)
  await assertRejectsCode(() => delegate(expectedScope), 'dispatch_scope_changed', 409)
  await plugins.disable(projects)
  await assertRejectsCode(() => delegate(null), 'dispatch_scope_changed', 409)
  await assertRejectsCode(() => suggest(null), 'discussion_scope_unavailable', 409)
})

test.for(['move', 'disable', 'reload', 'disabled before send'])('discussion source guard during submission (%s)', async (change, t) => {
  const { plugins, source, target, project, call, conversations, faux } = await fixture(t)
  const { id: projectId } = await project('create', { name: 'Design' })
  await project('attach', { projectId, conversationId: source })
  const { reference } = await call<DiscussionDestination>('suggest_discussion', {
    conversationId: source, suggestions: [{ title: 'Focus', draft: 'What should receive focus?' }],
  }, source)
  const meta = { [projects]: { scopeId: projectId } }
  if (change === 'disabled before send') {
    await plugins.disable(work)
    await assertRejectsCode(() => conversations.submitInput(target, 'Discuss', { references: [reference], meta }), 'reference_provider_unavailable')
    assert.equal((await project<{ project: Project | null }>('current', { conversationId: target })).project, null)
    return
  }
  // The last resolver holds the submission open until the source or its provider has changed.
  const last = { provider: 'ext:slow', id: 'last', label: 'Last' }
  await plugins.register({ id: last.provider, definePlugin(ctx) {
    ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
      async resolve() {
        if (change === 'move') {
          const other = await project('create', { name: 'Other' })
          await project('attach', { projectId: other.id, fromProjectId: projectId, conversationId: source })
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

test('停用项目后，独立会话仍可提议讨论、跟进、委托回报、查活动和成果', async t => {
  const { kernel, plugins, source, target, call, follow, dispatch, report, conversations, faux } = await fixture(t)
  const directory = () => plugins.getPublicDoc(work, 'scope-directory').value
  assert.deepEqual(directory(), { pluginId: projects, doc: 'directory' })
  await plugins.disable(projects)
  await waitFor(() => directory() === null)
  const proposal = await call<DiscussionDestination>('suggest_discussion', {
    conversationId: source, suggestions: [{ title: 'Build settings', draft: 'Which profiles?', targetConversationId: target }],
  }, source)
  const ui = plugins.listUi().filter(view => view.pluginId === work)
  const toolsByAction = ui.flatMap(view => view.surface === 'tool.view' && isJsonObject(view.spec) ? [view.spec] : [])
  assert.deepEqual(toolsByAction.filter(view => view.placement === 'after-answer').map(view => view.actionId), ['suggest_discussion'])
  for (const [action, en, zh] of [['dispatch', 'Delegate', '委托'], ['report', 'Report', '汇报']] as const) {
    const view = toolsByAction.find(view => view.actionId === action)
    assert.ok(view)
    assert.deepEqual(view.toolNames, [`collaboration_${action}`])
    assert.deepEqual(view.title, { en, 'zh-CN': zh })
    assert.ok(Array.isArray(view.line) && view.line.some(row => row.summary === (action === 'dispatch' ? 'targetConversationId' : 'recipientConversationId')))
    assert.equal(view.replaceRow, undefined)
    assert.equal(view.client, undefined)
    assert.deepEqual(view.detailClient, { module: 'timeline.tsx', export: 'CollaborationToolDetail' })
    assert.ok(ui.some(item => item.surface === 'timeline.renderer' && isJsonObject(item.spec) && item.spec.id === action))
  }
  assert.equal(proposal.scope, null)
  assert.equal(proposal.reference.provider, work)
  assert.equal(conversations.getConversation(target).completionSeq, 0)
  await call('track', { conversationId: source, tracking: 'open' })
  assert.equal(follow(source), 'open')
  const { request } = await dispatch()
  assert.equal(follow(target), 'open')
  await assertRejectsCode(() => call('report', { revision: 1, dispatchId: request.dispatchId, kind: 'result', summary: 'Invalid', entryId: 999999 }, target), 'not_found', 404)
  await report(request.dispatchId)
  assert.equal(follow(target), 'resolved')
  const { items } = await call<ConversationActivity>('activity', { conversationIds: [source, target] })
  assert.equal(items.find(i => i.conversation.id === target)?.report?.summary, 'Checked settings.')
  const upload = await kernel.artifacts.writeUploaded(target, { name: 'evidence.txt', bytes: Buffer.from('reviewed') })
  const artifacts = await call<ConversationArtifactPage>('artifacts', { conversationIds: [target] })
  assert.deepEqual(artifacts.items.map(i => i.artifact.id), [upload.id])
  const tools: string[][] = []
  const turn = async () => {
    const { id } = await conversations.createConversation({ title: 'Probe' })
    faux.setResponses([ctx => {
      tools.push(getCurrentTools(ctx.messages as never).map(tool => tool.name).filter(n => n.startsWith('collaboration_')).sort())
      return fauxAssistantMessage('OK')
    }])
    await conversations.submitInput(id, 'Check available tools.')
    await conversations.waitForIdle(id)
  }
  await turn()
  await plugins.disable(work)
  await turn()
  assert.deepEqual(tools, [['collaboration_consult', 'collaboration_dispatch', 'collaboration_report', 'collaboration_suggest_discussion'], []])
  assert.ok(!plugins.listActions().some(a => a.pluginId === work))
  assert.ok(!plugins.listUi().some(u => u.pluginId === work))
  await conversations.deleteConversation(target)
  assert.equal(kernel.sessionDocStore.get(work, 'tracking', target), undefined)
  await plugins.enable(work)
  assert.equal(follow(source), 'open')
  assert.equal((await call<DispatchList>('dispatches', { sourceConversationId: source })).dispatches[0]?.phase, 'completed')
  await plugins.enable(projects)
  await waitFor(() => directory() !== null)
  assert.deepEqual(directory(), { pluginId: projects, doc: 'directory' })
})

test('项目预览只列前三条，跟进索引保留全部四条阻塞并随回报、手动跟进和重新激活更新', async t => {
  const { plugins, source, target, project, call, conversations, faux } = await fixture(t)
  const { id: projectId } = await project('create', { name: 'Release' })
  const scope = { pluginId: projects, id: projectId }
  const index = () => plugins.getPublicDoc(work, TRACKING_DOC).value as ConversationTrackingDoc
  const targets = [target]
  while (targets.length < 4) targets.push((await conversations.createConversation({})).id)
  for (const conversationId of [source, ...targets]) await project('attach', { projectId, conversationId })
  const requests = new Map<number, string>()
  for (const conversationId of targets) {
    faux.setResponses([fauxAssistantMessage('Received.'), fauxAssistantMessage('Acknowledged.')])
    const { dispatchId } = await call<DispatchIdentity>('dispatch', { targetConversationId: conversationId, text: 'Check release' }, source)
    requests.set(conversationId, dispatchId)
    await conversations.waitForIdle(conversationId)
    await call('report', { revision: 1, dispatchId, kind: 'blocked', summary: 'Need input' }, conversationId)
    await conversations.waitForIdle(source)
  }
  assert.ok(targets.every(id => conversations.getConversation(id).status === 'done' && conversations.getConversation(id).unread))
  const attention = async (previewLimit?: number) => (await project<ConversationActivity>('activity', {
    projectId, ...(previewLimit && { previewLimit }),
  })).items.filter(item => item.bucket === 'attention').map(item => item.conversation.id)
  const preview = await attention(3)
  assert.equal(preview.length, 3)
  assert.deepEqual(new Set(await attention()), new Set(targets))
  const scopes = Object.fromEntries(targets.map(id => [id, [scope]]))
  assert.deepEqual(index().attentionScopes, scopes)
  const missing = targets.find(id => !preview.includes(id))!
  const track = (tracking: string) => call('track', { conversationId: missing, tracking })
  await track('resolved')
  assert.equal(index().attentionScopes?.[missing], undefined)
  await track('open')
  assert.deepEqual(index().attentionScopes, scopes)
  await plugins.disable(work)
  assert.deepEqual(await attention(), [])
  await project('detach', { projectId, conversationId: missing })
  await plugins.enable(work)
  delete scopes[missing]
  assert.deepEqual(index().attentionScopes, scopes)
  const [finished, closed, remaining] = preview
  assert.ok(finished && closed && remaining)
  faux.setResponses([fauxAssistantMessage('Acknowledged.')])
  await call('report', { revision: 1, dispatchId: requests.get(finished), kind: 'result', summary: 'Done' }, finished)
  await conversations.waitForIdle(source)
  await call('close_dispatch', { dispatchId: requests.get(closed), expectedRevision: 1 }, source)
  assert.deepEqual(index().attentionScopes, { [remaining]: [scope] })
})

test('最近回报插槽随协作启停，已移出项目的目标不能从任一项目的结果页回查', async t => {
  const { plugins, source, target, project, dispatch, report, call } = await fixture(t)
  const slots = () => plugins.listUi().filter(view => view.pluginId === work && view.surface === 'plugin.slot'
    && isJsonObject(view.spec) && view.spec.target === `${work}/results`)
  assert.equal(slots().length, 1)
  const a = await project('create', { name: 'A' })
  const b = await project('create', { name: 'B' })
  for (const conversationId of [source, target]) await project('attach', { projectId: a.id, conversationId })
  const results = (id: string) => call<DispatchList>('dispatches', { scope: { pluginId: projects, id }, orderBy: 'resultAt' })
  const { request } = await dispatch()
  assert.equal((await results(a.id)).total, 0)
  await report(request.dispatchId)
  assert.equal((await results(a.id)).dispatches[0]?.reports[0]?.summary, 'Checked settings.')
  await project('attach', { projectId: b.id, conversationId: target, fromProjectId: a.id })
  for (const id of [a.id, b.id]) assert.deepEqual(await results(id), { total: 0, dispatches: [] })
  await plugins.disable(work)
  assert.equal(slots().length, 0)
  await plugins.enable(work)
  assert.equal(slots().length, 1)
  assert.equal((await results(a.id)).total, 0)
})

test('跨项目委托只传工作要求，仅向发起人回报，双方均可查到工作和结果', async t => {
  const { plugins, source, target, project, dispatch, report, conversations, call, faux } = await fixture(t)
  const a = await project('create', { name: 'A', instructions: 'sender-instructions', resources: [{ kind: 'workspace', name: 'sender-files', id: 'root', nodeId: 'local', cwd: '/sender' }] })
  const b = await project('create', { name: 'B', instructions: 'receiver-instructions' })
  const other = await conversations.createConversation({ title: 'Observer' })
  for (const [id, group] of [[source, a], [target, b], [other.id, a]] as const) await project('attach', { projectId: group.id, conversationId: id })
  for (const [group, text] of [[a, 'sender-knowledge'], [b, 'receiver-knowledge']] as const) {
    await plugins.invokeAction('builtin:memory', 'set', { projectId: group.id, text })
  }
  const { request, prompt } = await dispatch()
  assert.match(prompt, /Inspect build settings/)
  assert.match(prompt, /receiver-instructions/)
  assert.match(prompt, /receiver-knowledge/)
  assert.doesNotMatch(prompt, /sender-knowledge|sender-instructions|sender-files/)
  faux.setResponses([fauxAssistantMessage('Acknowledged.')])
  await call('report', { revision: 1, dispatchId: request.dispatchId, kind: 'blocked', summary: 'External request' }, target)
  await conversations.waitForIdle(source)
  const index = plugins.getPublicDoc(work, TRACKING_DOC).value as ConversationTrackingDoc
  assert.deepEqual(index.attentionScopes?.[target], [{ pluginId: projects, id: b.id }])
  assert.equal((await project<ConversationActivity>('activity', { projectId: b.id })).items[0]?.bucket, 'attention')
  await report(request.dispatchId)
  assert.equal(conversations.getConversation(other.id).completionSeq, 0)
  const history = await call<DispatchList>('dispatches', { targetConversationId: target })
  assert.equal(history.dispatches[0]?.ownerConversationId, source)
  assert.equal(history.dispatches[0]?.reports[0]?.recipientConversationId, source)
  assert.equal((await project<ConversationActivity>('activity', { projectId: b.id })).items[0]?.report?.kind, 'result')
  for (const id of [a.id, b.id]) {
    const scope = { pluginId: projects, id }
    assert.equal((await call<DispatchList>('dispatches', { scope, orderBy: 'resultAt' })).total, 1)
    assert.equal((await call<{ total: number }>('work', { scope, includeClosed: true }, other.id)).total, 1)
  }
})

test('跟进随会话在项目间移动，停用协作后项目活动、归属与成果查询仍然可用', async t => {
  const { project, source, follow, plugins, call } = await fixture(t)
  const a = await project('create', { name: 'A' })
  const b = await project('create', { name: 'B' })
  const track = { conversationId: source, tracking: 'open' }
  await call('track', track)
  await project('attach', { projectId: a.id, conversationId: source })
  const read = async (projectId: string) => (await project<ConversationActivity>('activity', { projectId })).items[0]!
  assert.equal((await read(a.id)).tracking, 'open')
  await project('attach', { projectId: b.id, fromProjectId: a.id, conversationId: source })
  assert.equal((await read(b.id)).bucket, 'tracking')
  await project('detach', { projectId: b.id, conversationId: source })
  assert.equal(follow(source), 'open')
  await project('attach', { projectId: b.id, conversationId: source })
  await plugins.disable(work)
  assert.equal((await read(b.id)).bucket, 'recent')
  assert.deepEqual(await project('artifacts', { projectId: b.id }), { total: 0, items: [] })
  await plugins.enable(work)
  assert.equal((await read(b.id)).bucket, 'tracking')
  await project('delete', { projectId: b.id })
  assert.equal(follow(source), 'open')
})

test('外部代理只收到当前已投影的协作工具指引，不依赖项目上下文', async t => {
  const { conversations, plugins, source, target, dispatch, report } = await fixture(t)
  await plugins.disable(projects)
  const provider = plugins.consumeCapability<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID).find(p => p.pluginId === work)!.impl
  const base = { conversation: conversations.getConversation(source), nodeId: 'local', cwd: '/', isTopLevel: true, readOnly: false }
  const mcp = { connected: true, resolveActionTool: (key: string) => key === `${work}.suggest_discussion` ? { kind: 'direct' as const, toolName: 'offer_topic' } : undefined }
  const parts = await provider.buildContext({ ...base, mcp })
  assert.deepEqual(parts.map(p => p.scope), ['session_open'])
  assert.match(parts[0]!.text, /offer_topic/)
  assert.doesNotMatch(parts[0]!.text, /projects|collaboration_report/)
  assert.deepEqual(await provider.buildContext({ ...base, isTopLevel: false, mcp }), [])
  assert.deepEqual(await provider.buildContext({ ...base, mcp: { ...mcp, connected: false } }), [])
  const read = await provider.buildContext({ ...base, readOnly: true, mcp: {
    connected: true, resolveActionTool: key => ['activity', 'work', 'work_create'].includes(key.split('.').at(-1)!)
      ? { kind: 'direct' as const, toolName: `read_${key.split('.').at(-1)}` } : undefined,
  } })
  assert.match(read[0]!.text, /read_work.*read_activity.*global/)
  assert.doesNotMatch(read[0]!.text, /work_create|work_update|work_publish/)
  const { request } = await dispatch()
  const assigned = { ...base, conversation: conversations.getConversation(target), mcp: {
    connected: true, resolveActionTool: (key: string) => key === `${work}.report` ? { kind: 'meta' as const, metaToolName: 'invoke', actionId: key } : undefined,
  } }
  const pending = await provider.buildContext(assigned)
  assert.deepEqual(pending.map(p => p.scope), ['turn_constraint'])
  assert.ok(pending[0]!.text.includes(request.dispatchId) && pending[0]!.text.includes(`invoke(${work}.report)`))
  assert.deepEqual(await provider.buildContext({ ...assigned, readOnly: true }), [])
  await report(request.dispatchId)
  const settled = await provider.buildContext(assigned)
  assert.ok(settled.every(part => !part.text.includes(request.dispatchId)))
})

test('协作 revision 区分跟进与委托更新，回报重放不重复发布，重新激活更换代次', async t => {
  const { plugins, call, source, dispatch, report } = await fixture(t)
  const changes = () => plugins.getPublicDoc(work, 'revision').value as CollaborationRevision
  const initial = changes()
  await call('track', { conversationId: source, tracking: 'open' })
  assert.equal(changes().recent.at(-1), '')
  const { request } = await dispatch()
  assert.equal(changes().recent.at(-1), request.dispatchId)
  await report(request.dispatchId)
  const delivered = changes()
  assert.equal(delivered.recent.at(-1), request.dispatchId)
  assert.equal(delivered.generation, initial.generation)
  await report(request.dispatchId)
  assert.deepEqual(changes(), delivered)
  await plugins.disable(work)
  await plugins.enable(work)
  assert.notEqual(changes().generation, delivered.generation)
})

test('静默审核只允许本回合实际收到且已验收的工作发布最终回复',async t => {
  const {call,source,target,dispatch,conversations,faux} = await fixture(t)
  const other = await call<{workId:string}>('work_create',{title:'旧工作',text:'旧工作',requestId:'old'},source)
  await call('work_update',{workId:other.workId,operation:'cancel',expectedRevision:1,requestId:'closed'},source)
  const {request} = await dispatch()
  const {dispatchId} = request
  const publish = (workId:string) => fauxToolMsg('run_action',{actionId:`${work}.work_publish`,input:{workIds:[workId]}})
  await conversations.updateConversation(source,{unread:false})
  faux.setResponses([publish(other.workId),fauxAssistantMessage('内部信息')])
  await call('report',{dispatchId,revision:1,kind:'blocked',summary:'缺少复核'},target)
  await conversations.waitForIdle(source)
  assert.equal(conversations.getConversation(source).quiet,true)
  assert.equal(conversations.getConversation(source).unread,false)
  let reportId = ''
  faux.setResponses([async () => {
    const {dispatches} = await call<DispatchList>('dispatches',{dispatchId},source)
    reportId = dispatches[0]!.reports.at(-1)!.reportId
    await conversations.deleteConversation(target)
    return fauxToolMsg('run_action',{actionId:`${work}.work_update`,input:{workId:dispatchId,expectedRevision:1,requestId:'accept',operation:'accept',reportId}})
  },publish(dispatchId),fauxAssistantMessage('已核验')])
  await call('report',{dispatchId,revision:1,kind:'result',summary:'复核通过'},target)
  await conversations.waitForIdle(source)
  const {dispatches} = await call<DispatchList>('dispatches',{dispatchId},source)
  assert.equal(dispatches[0]?.decision?.reportId,reportId)
  assert.equal(conversations.getConversation(source).quiet,undefined)
  assert.equal(conversations.getConversation(source).unread,true)
  assert.equal(await conversations.getLastAssistantText(source),'已核验')
})
