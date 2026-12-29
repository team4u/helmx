import type { WorkDetail, WorkPage, WorkSummary } from '../src/collaboration/work-contracts.js'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, isJsonObject, type ConversationInput, type ConversationTrackingDoc, type ExternalAgentContextCapability, type PluginContextResolver } from '@helmx/protocol'
import { COLLABORATION_PLUGIN_ID as work, createCollaborationPlugin, type CollaborationRevision } from '../src/collaboration.js'
import type { ConversationActivity } from '../src/collaboration/activity.js'
import type { ConversationArtifactPage } from '../src/collaboration/artifacts.js'
import type { DispatchReceipt, ReportOutput } from '../src/collaboration/dispatch-actions.js'
import type { DiscussionDestination } from '../src/collaboration/discussion.js'
import { TRACKING_DOC } from '../src/collaboration/tracking.js'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, type ConversationActivityCapability } from '../src/contracts.js'
import type { WorkOwnerCandidatePage } from '../src/collaboration/work-owner-candidates.js'
import { createMemoryPlugin } from '../src/memory.js'
import { createSwarmPlugin, SWARM_PLUGIN_ID as swarm } from '../src/swarm.js'
import { PROJECTS_PLUGIN_ID as projects, createProjectsPlugin } from '../src/projects.js'
import type { Project } from '../src/projects/contracts.js'
import { assertRejectsCode, deferred, fauxToolMsg, openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'

test('强停空闲 Swarm 后只保护关联工作，重启与重新启用后仍须关闭旧版编组才能验收', async t => {
  const boot = (dataDir?: string) => openMinimalRuntime([createCollaborationPlugin(), createSwarmPlugin()], { t, dataDir })
  const first = await boot()
  let { plugins } = first.kernel
  const { id: conversationId } = await first.kernel.conversations.createConversation({})
  const invoke = <T = unknown>(plugin: string, action: string, input: object) => plugins.invokeAction(plugin, action, input, { conversationId }) as Promise<T>
  const create = (title: string) => invoke<{ workId: string }>(work, 'work_create', { title, text: title, requestId: title })
  const { workId } = await create('board')
  const changes = () => plugins.getPublicDoc(work, 'revision').value as CollaborationRevision
  const before = changes()
  const { groupId } = await invoke<{ groupId: string }>(swarm, 'create_group', { title: 'Board', workId })
  const created = changes()
  assert.equal(created.revision, before.revision)
  assert.deepEqual(created.executions?.recent, [workId])
  await invoke(swarm, 'update_group', { groupId, objective: 'New objective' })
  assert.deepEqual(changes(), created)
  await invoke(swarm, 'update_group', { groupId, title: 'Renamed board' })
  assert.equal(changes().revision, before.revision)
  assert.deepEqual(changes().executions?.recent, [workId, workId])
  const detail = () => invoke<WorkDetail>(work, 'work_detail', { workId })
  const report = (workId: string, revision: number) => invoke<ReportOutput>(work, 'report', { workId, revision, kind: 'result', summary: 'Checked' })
  const accept = (workId: string, reportId: string, expectedRevision: number) => invoke<WorkSummary>(work, 'work_update', {
    workId, reportId, expectedOwnerVersion: 0, expectedRevision, requestId: 'accept', operation: 'accept',
  })
  first.faux.setResponses([fauxAssistantMessage('Updated')])
  await invoke(work, 'work_update', { workId, operation: 'amend', text: 'Review again', requestId: 'revise', expectedRevision: 1, expectedOwnerVersion: 0 })
  await first.kernel.conversations.waitForIdle(conversationId)
  const { reportId } = await report(workId, 2)
  assert.ok(!(await detail()).operations.includes('accept'))
  const prior = changes()
  await plugins.disable(swarm, { force: true })
  assert.equal(changes().executions!.revision, prior.executions!.revision + 1)
  async function protectedWork() {
    const item = await detail()
    assert.deepEqual(item.unavailable, [swarm])
    assert.ok(!item.operations.includes('accept'))
    await assertRejectsCode(() => accept(workId, reportId, 2), 'work_conflict')
  }
  await protectedWork()
  await first.kernel.close()
  const next = await boot(first.kernel.dataDir)
  plugins = next.kernel.plugins
  assert.equal(plugins.get(swarm)?.enabled, false)
  await protectedWork()
  const other = await create('independent')
  const result = await report(other.workId, 1)
  const page = await invoke<WorkPage>(work, 'work', {})
  assert.ok(page.unavailable.includes(swarm))
  assert.ok(page.items.find(i => i.workId === other.workId)?.operations.includes('accept'))
  assert.equal((await accept(other.workId, result.reportId, 1)).phase, 'completed')
  await plugins.enable(swarm)
  const restored = await detail()
  assert.deepEqual(restored.unavailable, [])
  assert.deepEqual(restored.executions?.map(r => [r.id, r.revision, r.status]), [[groupId, 1, 'idle']])
  assert.deepEqual(restored.runIds, [groupId])
  assert.equal(restored.hasRunningExecution, undefined)
  await assertRejectsCode(() => accept(workId, reportId, 2), 'work_conflict')
  await plugins.disable(work)
  await invoke(swarm, 'close_group', { groupId })
  await plugins.enable(work)
  await plugins.disable(swarm)
  assert.deepEqual((await detail()).unavailable, [])
  assert.equal((await accept(workId, reportId, 2)).phase, 'completed')
})

test('执行通知只采样对应提供方一次，独立更新执行版本，提供方出错和恢复均通知', async t => {
  const { kernel: { plugins, conversations } } = await openMinimalRuntime([createCollaborationPlugin()], { t })
  const { id: conversationId } = await conversations.createConversation({})
  const { workId } = await plugins.invokeAction(work, 'work_create', { title: 'Build', text: 'Run tests', requestId: 'build' }, { conversationId }) as WorkSummary
  const changes = () => plugins.getPublicDoc(work, 'revision').value as CollaborationRevision
  let run = false, failed = false
  async function provider(id: string) {
    let count = 0, publish!: () => void
    await plugins.register({ id, definePlugin(ctx) {
      const doc = ctx.sessionDoc('runs', 0, { public: true, durable: false })
      publish = () => doc.update(conversationId, n => n + 1)
      ctx.provide<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID, {
        activityDocs: ['runs'], active(ids) {
          count++
          if (failed) throw new Error('Unavailable')
          return run && ids.has(conversationId) ? [{ conversationId, execution: {
            workId, id: 'build', revision: 1, kind: 'workflow', status: 'running', title: 'Build',
          } }] : []
        },
      })
    } })
    return { publish, count: () => count }
  }
  const a = await provider('test:tasks'), b = await provider('test:others')
  const baseline = changes(), first = a.count(), second = b.count()
  run = true
  a.publish()
  assert.deepEqual([a.count() - first, b.count() - second], [1, 0])
  assert.equal(changes().revision, baseline.revision)
  assert.deepEqual(changes().executions?.recent, [workId])
  a.publish()
  assert.equal(changes().executions?.revision, 1)
  run = false
  a.publish()
  assert.equal(changes().executions?.revision, 2)
  failed = true
  a.publish()
  assert.equal(changes().executions?.recent.at(-1), '')
  failed = false
  a.publish()
  assert.equal(changes().executions?.revision, 4)
  assert.equal(changes().revision, baseline.revision)
})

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
    const request = await call<DispatchReceipt>('dispatch', { targetConversationId: target, text: 'Inspect build settings.', requestId: 'check' }, source)
    await conversations.waitForIdle(target)
    assert.equal(conversations.getConversation(target).status, 'done')
    return { request, prompt }
  }
  const report = async (workId: string) => {
    faux.setResponses([fauxAssistantMessage('Acknowledged.')])
    const receipt = await call<ReportOutput>('report', { revision: 1, workId, summary: 'Checked settings.', kind: 'result', requestId: 'done' }, target)
    assert.equal(receipt.delivery, 'delivered')
    assert.equal(receipt.recipientConversationId, source)
    await conversations.waitForIdle(source)
    await call('work_update', { workId,reportId:receipt.reportId,operation:'accept',requestId:'accept',expectedOwnerVersion: 0, expectedRevision:1 },source)
  }
  return { kernel, conversations, plugins, faux, source, target, project, call, follow, dispatch, report }
}

test('同一用户输入中重复登记只保留一项，原请求号可重试，新输入仍可发起相同工作', async t => {
  const { conversations, faux, call, source } = await fixture(t)
  const create = (requestId: string) => fauxToolMsg('run_action', {
    actionId: `${work}.work_create`, input: { title: '构建', text: '稍后核对结果', requestId },
  })
  const records = () => call<WorkPage>('work', { includeClosed: true }, source)
  faux.setResponses([create('first'), create('first'), create('retry'), fauxAssistantMessage('已登记')])
  await conversations.submitInput(source, '稍后核对结果')
  await conversations.waitForIdle(source)
  const page = await records()
  assert.equal(page.total, 1)
  const results = (await conversations.getConversationDetail(source)).entries.filter(e => e.kind === 'pi.tool-result')
  assert.deepEqual(results.map(e => !!(e.model?.[0] as { isError?: boolean }).isError), [false, false, true])
  assert.ok(JSON.stringify(results[2]).includes(page.items[0]!.workId))
  faux.setResponses([create('again'), fauxAssistantMessage('已登记')])
  await conversations.submitInput(source, '再安排一份')
  await conversations.waitForIdle(source)
  assert.equal((await records()).total, 2)
})

test('复用未命名会话时，派工标题和首条投递正文都不改变会话名', async t => {
  const { source, faux, conversations, call } = await fixture(t)
  const { id, title } = await conversations.createConversation({})
  assert.equal(title, '')
  faux.setResponses([fauxAssistantMessage('已收到')])
  const { workId } = await call<DispatchReceipt>('dispatch', { targetConversationId: id, title: '检查构建', text: '核对最新的构建日志' }, source)
  await conversations.waitForIdle(id)
  assert.equal(conversations.getConversation(id).title, '')
  const record = await call<WorkDetail>('work_detail', { workId }, source)
  assert.equal(record?.title, '检查构建')
  assert.equal(record?.text, '核对最新的构建日志')
})

test('同一输入换请求号重复派给忙碌的会话，只排队一次且不等待对方完成', async t => {
  const { source, target, faux, conversations, call } = await fixture(t)
  const entered = deferred(), release = deferred()
  const delegate = (requestId: string) => fauxToolMsg('collaboration_dispatch', {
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
    assert.equal((await call<WorkPage>('work', { includeClosed: true }, source)).total, 1)
    assert.equal(conversations.getConversation(target).status, 'working')
    const rows = (await conversations.getConversationDetail(source)).entries.filter(e => e.kind === 'pi.tool-result')
    assert.deepEqual(rows.map(e => !!(e.model?.[0] as { isError?: boolean }).isError), [false, false, true])
    assert.match(JSON.stringify(rows[2]), /work_already_registered|already has work/)
  } finally { release.resolve() }
  await conversations.waitForIdle(target)
  assert.equal(conversations.getConversation(target).title, 'Target')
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
  const dispatch = () => plugins.invokeAction(work, 'dispatch', request, { conversationId: source.id }) as Promise<DispatchReceipt>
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
  assert.equal(input.meta?.workId, result.workId)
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
  assert.equal(follow(target), null)
  await assertRejectsCode(() => call('report', { revision: 1, workId: request.workId, kind: 'result', summary: 'Invalid', entryId: 999999 }, target), 'not_found', 404)
  await report(request.workId)
  assert.equal(follow(target), null)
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
  assert.equal((await call<WorkPage>('work', { range: 'global', includeClosed: true, sourceConversationId: source })).items[0]?.phase, 'completed')
  await plugins.enable(projects)
  await waitFor(() => directory() !== null)
  assert.deepEqual(directory(), { pluginId: projects, doc: 'directory' })
})

test('项目预览和跟进索引保留阻塞原因，负责人可处理的工作不打扰用户', async t => {
  const { plugins, source, target, project, call, conversations, faux } = await fixture(t)
  const { id: projectId } = await project('create', { name: 'Release' })
  const index = () => plugins.getPublicDoc(work, TRACKING_DOC).value as ConversationTrackingDoc
  const targets = [target]
  while (targets.length < 4) targets.push((await conversations.createConversation({})).id)
  for (const conversationId of [source, ...targets]) await project('attach', { projectId, conversationId })
  const requests = new Map<number, string>()
  for (const conversationId of targets) {
    faux.setResponses([fauxAssistantMessage('Received.'), fauxAssistantMessage('Acknowledged.')])
    const { workId } = await call<DispatchReceipt>('dispatch', { targetConversationId: conversationId, text: 'Check release' }, source)
    requests.set(conversationId, workId)
    await conversations.waitForIdle(conversationId)
    await call('report', { revision: 1, workId, kind: 'blocked', summary: 'Need input' }, conversationId)
    await conversations.waitForIdle(source)
  }
  assert.ok(targets.every(id => conversations.getConversation(id).status === 'done' && conversations.getConversation(id).unread))
  const page = await project<ConversationActivity>('activity', { projectId, previewLimit: 3 })
  assert.equal(page.items.length, 3)
  assert.ok(page.items.every(item => item.bucket === 'unread_done'))
  const blockers = () => index().work?.filter(w => w.phase === 'blocked').map(w => w.targetConversationId)
  assert.deepEqual(new Set(blockers()), new Set(targets))
  assert.ok(index().work?.every(w => !w.requiresUser && w.summary === 'Need input'))
  const [missing, finished, closed, remaining] = targets
  assert.ok(missing && finished && closed && remaining)
  await call('track', { conversationId: missing, tracking: 'resolved' })
  assert.equal(index().byConversation[missing], undefined)
  assert.ok(index().work?.some(w => w.targetConversationId === missing))
  await call('track', { conversationId: missing, tracking: 'open' })
  await plugins.disable(work)
  await project('detach', { projectId, conversationId: missing })
  await plugins.enable(work)
  assert.deepEqual(new Set(blockers()), new Set([finished, closed, remaining]))
  faux.setResponses([fauxAssistantMessage('Acknowledged.')])
  await call('report', { revision: 1, workId: requests.get(finished), kind: 'result', summary: 'Done' }, finished)
  await conversations.waitForIdle(source)
  await call('work_update', { operation: 'stop_waiting', requestId: 'stop-waiting', workId: requests.get(closed), expectedOwnerVersion: 0, expectedRevision: 1 }, source)
  assert.deepEqual(blockers(), [remaining])
})

test('最近回报插槽随协作启停，已移出项目的目标不能从任一项目的结果页回查', async t => {
  const { plugins, source, target, project, dispatch, report, call } = await fixture(t)
  const slots = () => plugins.listUi().filter(view => view.pluginId === work && view.surface === 'plugin.slot'
    && isJsonObject(view.spec) && view.spec.target === `${work}/results`)
  assert.equal(slots().length, 1)
  const a = await project('create', { name: 'A' })
  const b = await project('create', { name: 'B' })
  for (const conversationId of [source, target]) await project('attach', { projectId: a.id, conversationId })
  const results = (id: string) => call<WorkPage>('work', { scope: { pluginId: projects, id }, orderBy: 'resultAt' })
  const { request } = await dispatch()
  assert.equal((await results(a.id)).total, 0)
  await report(request.workId)
  assert.equal((await results(a.id)).items[0]?.summary, 'Checked settings.')
  await project('attach', { projectId: b.id, conversationId: target, fromProjectId: a.id })
  for (const id of [a.id, b.id]) assert.deepEqual(await results(id), { total: 0, items: [], unavailable: [] })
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
  await call('report', { revision: 1, workId: request.workId, kind: 'blocked', summary: 'External request' }, target)
  await conversations.waitForIdle(source)
  const index = plugins.getPublicDoc(work, TRACKING_DOC).value as ConversationTrackingDoc
  assert.deepEqual(index.work?.[0]?.targetScope, { pluginId: projects, id: b.id })
  assert.equal(index.work?.[0]?.requiresUser, undefined)
  assert.equal((await project<ConversationActivity>('activity', { projectId: b.id })).items[0]?.bucket, 'unread_done')
  await report(request.workId)
  assert.equal(conversations.getConversation(other.id).completionSeq, 0)
  const history = await call<WorkPage>('work', { range: 'global', includeClosed: true, targetConversationId: target })
  assert.equal(history.items[0]?.ownerConversationId, source)
  assert.equal(history.items[0]?.recipientConversationId, source)
  assert.equal((await project<ConversationActivity>('activity', { projectId: b.id })).items[0]?.report?.kind, 'result')
  for (const id of [a.id, b.id]) {
    const scope = { pluginId: projects, id }
    assert.equal((await call<WorkPage>('work', { scope, orderBy: 'resultAt' })).total, 1)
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
  assert.equal((await read(b.id)).bucket, 'idle')
  assert.equal((await read(b.id)).tracking, 'open')
  await project('detach', { projectId: b.id, conversationId: source })
  assert.equal(follow(source), 'open')
  await project('attach', { projectId: b.id, conversationId: source })
  await plugins.disable(work)
  assert.equal((await read(b.id)).bucket, 'idle')
  assert.equal((await read(b.id)).tracking, undefined)
  assert.deepEqual(await project('artifacts', { projectId: b.id }), { total: 0, items: [] })
  await plugins.enable(work)
  assert.equal((await read(b.id)).bucket, 'idle')
  assert.equal((await read(b.id)).tracking, 'open')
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
  assert.ok(pending[0]!.text.includes(request.workId) && pending[0]!.text.includes(`invoke(${work}.report)`))
  assert.deepEqual(await provider.buildContext({ ...assigned, readOnly: true }), [])
  await report(request.workId)
  const settled = await provider.buildContext(assigned)
  assert.ok(settled.every(part => !part.text.includes(request.workId)))
})

test('协作 revision 区分跟进与委托更新，回报重放不重复发布，重新激活更换代次', async t => {
  const { plugins, call, source, dispatch, report } = await fixture(t)
  const changes = () => plugins.getPublicDoc(work, 'revision').value as CollaborationRevision
  const initial = changes()
  await call('track', { conversationId: source, tracking: 'open' })
  assert.equal(changes().recent.at(-1), '')
  const { request } = await dispatch()
  assert.equal(changes().recent.at(-1), request.workId)
  await report(request.workId)
  const { workId } = request
  const summary = (await call<WorkPage>('work', { workId }, source)).items[0]!
  const { text, reports, changes: edits, deliveryIssues, unavailable, decision, independent, worktreeId, lastSubmissionId, turnEnded, error, ...shared } = await call<WorkDetail>('work_detail', { workId }, source)
  assert.deepEqual(shared, summary)
  const delivered = changes()
  assert.equal(delivered.recent.at(-1), request.workId)
  assert.equal(delivered.generation, initial.generation)
  await report(request.workId)
  assert.deepEqual(changes(), delivered)
  await plugins.disable(work)
  await plugins.enable(work)
  assert.notEqual(changes().generation, delivered.generation)
})

test('静默审核只允许本回合实际收到且已验收的工作发布最终回复',async t => {
  const {call,source,target,dispatch,conversations,faux} = await fixture(t)
  const other = await call<{workId:string}>('work_create',{title:'旧工作',text:'旧工作',requestId:'old'},source)
  await call('work_update',{workId:other.workId,operation:'cancel',expectedOwnerVersion: 0, expectedRevision:1,requestId:'closed'},source)
  const {request} = await dispatch()
  const {workId} = request
  const publish = (workId:string) => fauxToolMsg('run_action',{actionId:`${work}.work_publish`,input:{workIds:[workId]}})
  await conversations.updateConversation(source,{unread:false})
  faux.setResponses([publish(other.workId),fauxAssistantMessage('内部信息')])
  await call('report',{workId,revision:1,kind:'blocked',summary:'缺少复核'},target)
  await conversations.waitForIdle(source)
  assert.equal(conversations.getConversation(source).quiet,true)
  assert.equal(conversations.getConversation(source).unread,false)
  let reportId = ''
  faux.setResponses([async () => {
    const detail = await call<WorkDetail>('work_detail', { workId }, source)
    reportId = detail.reportId!
    await conversations.deleteConversation(target)
    return fauxToolMsg('run_action',{actionId:`${work}.work_update`,input:{workId,expectedOwnerVersion: 0, expectedRevision:1,requestId:'accept',operation:'accept',reportId}})
  },publish(workId),fauxAssistantMessage('已核验')])
  await call('report',{workId,revision:1,kind:'result',summary:'复核通过'},target)
  await conversations.waitForIdle(source)
  const detail = await call<WorkDetail>('work_detail', { workId }, source)
  assert.equal(detail.decision?.reportId,reportId)
  assert.equal(conversations.getConversation(source).quiet,undefined)
  assert.equal(conversations.getConversation(source).unread,true)
  assert.equal(await conversations.getLastAssistantText(source),'已核验')
})

async function delegatedReview(t: TestContext) {
  const env = await fixture(t)
  const { conversations, source, call, faux } = env
  faux.setResponses([
    fauxToolMsg('collaboration_dispatch', { title: '核对构建设置', text: '内部说明，核对构建设置', requestId: 'build' }),
    fauxAssistantMessage('收到'), fauxAssistantMessage('收到'),
  ])
  await conversations.submitInput(source, '请另开会话核对构建设置')
  await conversations.waitForIdle(source)
  const [task] = (await call<WorkPage>('work', { includeClosed: true }, source)).items
  assert.ok(task)
  const { workId, targetConversationId: target } = task
  await conversations.waitForIdle(target)
  await conversations.updateConversation(source, { unread: false })
  const last = (await conversations.getConversationDetail(source)).entries.at(-1)!.id
  const replies = async () => (await conversations.getConversationDetail(source, { view: 'dialogue' })).entries
    .filter(e => e.id > last && e.kind === 'pi.assistant').map(e => (e.model![0] as { content: { text: string }[] }).content.map(b => b.text).join(''))
  const review = async () => {
    const detail = await call<WorkDetail>('work_detail', { workId }, source)
    const reportId = detail.reportId!
    return fauxToolMsg('run_action', { actionId: `${work}.work_update`, input: {
      workId, expectedOwnerVersion: detail.ownerVersion, expectedRevision: detail.revision, requestId: 'accept', operation: 'accept', reportId,
    } })
  }
  const deliver = () => call<ReportOutput>('report', { workId, revision: 1, kind: 'result', summary: '内部回报原文', requestId: 'result' }, target)
  return { ...env, target, workId, review, deliver, replies }
}

test('用户委托在静默回合验收但未显式发布时，正文仅出现一次可回看的验收结论', async t => {
  const { source, target, call, conversations, faux, workId, review, deliver, replies } = await delegatedReview(t)
  faux.setResponses([review, review, fauxAssistantMessage('内部审核过程，不应显示')])
  const receipt = await deliver()
  await conversations.waitForIdle(source)
  const detail = await call<WorkDetail>('work_detail', { workId }, source)
  assert.equal(detail.decision?.reportId, receipt.reportId)
  assert.deepEqual(await replies(), [`「核对构建设置」已完成并通过验收。[查看执行会话 #${target}](conversation:${target})`])
  assert.partialDeepStrictEqual(conversations.getConversation(source), { status: 'done', unread: true })
  await conversations.updateConversation(source, { unread: false })
  await deliver()
  await conversations.waitForIdle(source)
  assert.equal((await replies()).length, 1)
  assert.equal(conversations.getConversation(source).unread, false)
})

const publishReview = (...workIds: string[]) => fauxToolMsg('run_action', { actionId: `${work}.work_publish`, input: { workIds } })
const reviewChange = (workId: string, operation: string, details = {}) => fauxToolMsg('run_action', {
  actionId: `${work}.work_update`, input: { workId, expectedOwnerVersion: 0, expectedRevision: 1, requestId: operation, operation, ...details },
})

test('同批结果只发布已验收项，失败的混合发布不能公开其他审核内容', async t => {
  const { plugins, source, target, call, conversations, faux, workId, replies, deliver } = await delegatedReview(t)
  const dispatch = async (text: string) => {
    faux.setResponses([fauxAssistantMessage('收到')])
    const result = await plugins.invokeAction(work, 'dispatch', { targetConversationId: target, text, requestId: text },
      { conversationId: source }, { surface: 'http', authKind: 'user' }) as DispatchReceipt
    await conversations.waitForIdle(target)
    return result.workId
  }
  const second = await dispatch('核对测试')
  const third = await dispatch('待补证的工作')
  const started = deferred(), release = deferred()
  faux.setResponses([async () => { started.resolve(); await release.promise; return fauxAssistantMessage('原回合结束') }])
  await conversations.submitInput(source, '先处理另一件事')
  await started.promise
  try {
    const a = await deliver()
    const send = (workId: string) => call<ReportOutput>('report', { workId, revision: 1, kind: 'result', summary: '不公开的报告' }, target)
    const b = await send(second), c = await send(third)
    assert.deepEqual([a.delivery, b.delivery, c.delivery], ['pending', 'pending', 'pending'])
    faux.appendResponses([
      reviewChange(workId, 'accept', { reportId: a.reportId, userMessage: '构建配置有效。' }),
      reviewChange(second, 'accept', { reportId: b.reportId, userMessage: '三档测试通过。' }),
      reviewChange(third, 'accept', { reportId: a.reportId }),
      publishReview(workId, second, third), publishReview(workId), fauxAssistantMessage('待补证的工作也完成了'),
    ])
  } finally { release.resolve() }
  await waitFor(async () => (await replies()).length >= 2)
  await conversations.waitForIdle(source)
  const [original, combined, ...extra] = await replies()
  assert.equal(original, '原回合结束')
  assert.equal(extra.length, 0)
  assert.match(combined!, /核对构建设置.*构建配置有效。/)
  assert.match(combined!, /三档测试通过。/)
  assert.doesNotMatch(combined!, /待补证|不公开|内部回报|核对测试/)
  assert.equal((await call<WorkPage>('work', { workId: third }, source)).items[0]?.phase, 'review')
})

test('显式合并回复覆盖自动结论，核查及发布后工具消息仍然静默', async t => {
  const { source, target, conversations, faux, workId, review, deliver, replies } = await delegatedReview(t)
  const text = `构建检查已通过。[回看](conversation:${target})`
  faux.setResponses([review, publishReview(workId), publishReview(workId), fauxToolMsg('run_action', { discover: true }), fauxAssistantMessage(text)])
  await deliver()
  await conversations.waitForIdle(source)
  assert.deepEqual(await replies(), [text])
  assert.equal(conversations.getConversation(source).unread, true)
})

test('只收到报告不公开，普通公开回合验收不追加结论', async t => {
  const { source, conversations, faux, workId, deliver, replies } = await delegatedReview(t)
  faux.setResponses([publishReview(workId), fauxAssistantMessage('还在核查')])
  const { reportId } = await deliver()
  await conversations.waitForIdle(source)
  assert.deepEqual(await replies(), [])
  assert.equal(conversations.getConversation(source).unread, false)
  faux.setResponses([reviewChange(workId, 'accept', { reportId }), fauxAssistantMessage('我核对了设置，配置有效。')])
  await conversations.submitInput(source, '验收一下')
  await conversations.waitForIdle(source)
  assert.deepEqual(await replies(), ['我核对了设置，配置有效。'])
})

test('验收后生成失败，继续时从已提交的决定恢复一条结论', async t => {
  const { source, target, conversations, faux, review, deliver, replies } = await delegatedReview(t)
  faux.setResponses([review, fauxAssistantMessage('失败前的内部文字', { stopReason: 'error', errorMessage: 'boom' }), fauxAssistantMessage('内部续跑')])
  await deliver()
  await conversations.waitForIdle(source)
  assert.equal(conversations.getConversation(source).status, 'error')
  await conversations.continueConversation(source)
  await conversations.waitForIdle(source)
  assert.deepEqual((await replies()).filter(Boolean), [`「核对构建设置」已完成并通过验收。[查看执行会话 #${target}](conversation:${target})`])
  assert.equal(conversations.getConversation(source).unread, true)
})

test('临时阻塞不打扰，确认无法完成后仅公开原因和下一步', async t => {
  const { call, source, target, conversations, faux, workId, replies } = await delegatedReview(t)
  const block = (summary: string) => call('report', { workId, revision: 1, kind: 'blocked', summary }, target)
  faux.setResponses([publishReview(workId), fauxAssistantMessage('稍后重试')])
  await block('网络波动')
  await conversations.waitForIdle(source)
  assert.deepEqual(await replies(), [])
  assert.equal(conversations.getConversation(source).unread, false)
  const userMessage = '原始配置已删除，请提供新的配置文件。'
  faux.setResponses([reviewChange(workId, 'cancel', { userMessage }), fauxAssistantMessage('内部讨论')])
  await block('私密路径')
  await conversations.waitForIdle(source)
  assert.deepEqual(await replies(), [`「核对构建设置」未完成，已停止。${userMessage}\n\n[查看执行会话 #${target}](conversation:${target})`])
  assert.equal(conversations.getConversation(source).unread, true)
})

for (const stage of ['beforePublish', 'afterPublish', 'automatic', 'retry', 'rework']) {
  test(`审核与用户输入独立调度，公开结果、排队、撤回和续跑不串轮 (${stage})`, async t => {
    const { source, target, conversations, faux, review, deliver, replies, workId, kernel } = await delegatedReview(t)
    const started = deferred(), release = deferred()
    const publicEvents: unknown[] = []
    const live: Array<{ id: number; readingTurnId?: number; replySource?: { label: string } }> = []
    t.onTestFinished(kernel.events.subscribe(({ event }) => {
      if (event.type === 'conversation.entry' && 'entry' in event && event.conversationId === source) live.push(event.entry)
      if (event.type === 'turn.settled') publicEvents.push(event)
    }))
    const explicit = stage === 'beforePublish' || stage === 'afterPublish'
    const pause = async () => {
      started.resolve()
      await release.promise
      return stage === 'retry' ? fauxAssistantMessage('内部失败片段', { stopReason: 'error', errorMessage: 'boom' })
        : stage === 'afterPublish' ? fauxAssistantMessage('已核对构建。') : fauxToolMsg('run_action', { discover: true })
    }
    faux.setResponses([
      ...(stage === 'rework' ? [] : [review]), ...(stage === 'afterPublish' ? [publishReview(workId)] : []), pause,
      ...(stage === 'beforePublish' ? [publishReview(workId)] : []),
      ...(stage === 'afterPublish' ? [] : [fauxAssistantMessage(explicit ? '已核对构建。' : '内部过程')]),
      fauxAssistantMessage('无需修改。'),
    ])
    try {
      await deliver()
      await started.promise
      const submit = () => conversations.submitInput(source, '还要改配置吗？', { whenBusy: 'steer', requestId: 'question' })
      const human = await submit()
      assert.equal(human.status, 'accepted')
      assert.deepEqual(await submit(), human)
      assert.equal((await conversations.readQueuedInput(source, human.submissionId))?.mode, 'followUp')
      await assertRejectsCode(() => conversations.promoteQueuedInput(source, human), 'conversation_busy', 409)
      const other = await conversations.submitInput(source, '可撤回', { whenBusy: 'followUp' })
      assert.equal(other.status, 'accepted')
      assert.equal((await conversations.withdrawQueuedInput(source, other)).status, 'withdrawn')
      assert.equal(conversations.getConversation(source).quiet, true)
      assert.equal(conversations.getConversation(source).unread, false)
    } finally { release.resolve() }
    await conversations.waitForIdle(source)
    if (stage === 'retry') {
      assert.equal(conversations.getConversation(source).status, 'error')
      const sub = await conversations.getConversationSubmission(source, 'question')
      await assertRejectsCode(() => conversations.promoteQueuedInput(source, { submissionId: sub!.id }), 'conversation_busy', 409)
      await assertRejectsCode(() => conversations.compactConversation(source), 'conversation_busy', 409)
      const later = await conversations.submitInput(source, '补充条件', { requestId: 'extra' })
      assert.equal(later.status, 'accepted')
      assert.equal((await conversations.readQueuedInput(source, later.submissionId))?.mode, 'followUp')
      assert.equal((await conversations.withdrawQueuedInput(source, later)).status, 'withdrawn')
      await conversations.continueConversation(source)
      await conversations.waitForIdle(source)
    }
    const conclusion = explicit ? '已核对构建。' : `「核对构建设置」已完成并通过验收。[查看执行会话 #${target}](conversation:${target})`
    const published = stage !== 'rework'
    assert.deepEqual(await replies(), published ? [conclusion, '无需修改。'] : ['无需修改。'])
    const page = await conversations.getConversationDetail(source, { view: 'dialogue', turns: published ? 2 : 1 })
    const projection = (row: typeof live[number]) => [row.id, row.readingTurnId, row.replySource]
    assert.deepEqual(live.map(projection), page.entries.map(projection))
    assert.doesNotMatch(JSON.stringify(page), /内部|可撤回/)
    assert.doesNotMatch(JSON.stringify(publicEvents), /内部回报原文|内部失败片段|Quiet review|内部过程/)
    assert.match(JSON.stringify(publicEvents), /无需修改/)
    if (published) assert.match(JSON.stringify(publicEvents), /已核对构建|已完成并通过验收/)
    const [question, answer] = page.entries.slice(-2)
    assert.equal(question?.kind, 'helmx.input')
    assert.equal(answer?.readingTurnId, question?.id)
    if (published) {
      const entry = page.entries[0]!
      assert.equal(entry.readingTurnId, entry.id)
      assert.equal(entry.replySource?.label, `工作回报 · #${target}`)
      const outline = await conversations.getConversationDetail(source, { view: 'outline', q: entry.replySource!.label })
      assert.deepEqual(outline.outline?.map(row => [row.entryId, row.answerEntryId, row.origin]), [[entry.id, entry.id, 'agent']])
      assert.deepEqual(projection(await conversations.getConversationEntry(source, entry.id)), projection(entry))
    }
    assert.equal(conversations.getConversation(source).unread, true)
  })
}

test('交接候选按置顶与更新时间分页，在完整候选范围内搜索并核实项目归属', async t => {
  const { source, target, project, plugins, conversations, call } = await fixture(t)
  const pinned = await conversations.createConversation({ title: 'Pinned owner' })
  await conversations.updateConversation(pinned.id, { pinned: true })
  const linked = await conversations.createConversation({ title: 'Remote reviewer' })
  const recent = await conversations.createConversation({ title: 'Newest owner' })
  const archived = await conversations.createConversation({ title: 'Ineligible', tags: ['helmx:archived'] })
  const automated = await conversations.createConversation({ title: 'Background owner', ownedBy: 'helmx' })
  const child = await conversations.createConversation({ title: 'Ineligible', ownedBy: 'human', parentConversationId: source })
  const archivedMember = await conversations.createConversation({ title: 'Ineligible' })
  const group = await project('create', { name: 'Release preparation' })
  const archivedGroup = await project('create', { name: 'Archived group' })
  await project('attach', { projectId: group.id, conversationId: linked.id })
  await project('attach', { projectId: archivedGroup.id, conversationId: archivedMember.id })
  await project('archive', { projectId: archivedGroup.id })

  const page = (input: { q?: string; after?: WorkOwnerCandidatePage['next'] } = {}) =>
    call<WorkOwnerCandidatePage>('work_owner_candidates', { currentOwnerId: source, limit: 1, ...input })
  const listed: WorkOwnerCandidatePage['items'] = []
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
  const verify = (candidateId: number) => call<WorkOwnerCandidatePage>('work_owner_candidates', { currentOwnerId: source, candidateId })
  assert.deepEqual((await verify(linked.id)).items, [match])
  assert.deepEqual((await verify(automated.id)).items.map(c => c.id), [automated.id])
  for (const id of [source, archived.id, child.id, archivedMember.id]) assert.deepEqual((await verify(id)).items, [])
  assert.deepEqual((await page({ q: `#${linked.id}` })).items.map(c => c.id), [linked.id])
  assert.deepEqual((await page({ q: 'ineligible' })).items, [])
  assert.ok(!listed.some(row => [archived.id, child.id, archivedMember.id, source].includes(row.id)))
  const moved = await project('create', { name: 'New project' })
  await project('attach', { projectId: moved.id, fromProjectId: group.id, conversationId: linked.id })
  assert.deepEqual((await page({ q: 'Remote reviewer' })).items[0]?.scope, { pluginId: projects, id: moved.id })
  assert.deepEqual((await page({ q: 'release preparation' })).items, [])
  await plugins.disable(projects)
  assert.deepEqual((await page({ q: 'Remote reviewer' })).items, [])
  assert.deepEqual((await page({ q: 'Pinned owner' })).items[0]?.scope, null)
})

test('交接候选续页在未读会话越过游标或项目目录变更后从首屏重读', async t => {
  const { source, target, project, conversations, call, faux } = await fixture(t)
  const group = await project('create', { name: 'Original project name' })
  await project('attach', { projectId: group.id, conversationId: target })
  const older = await conversations.createConversation({ title: 'Older owner' })
  for (let i = 0; i < 32; i++) await conversations.createConversation({ title: `Candidate ${i}` })
  const page = (after?: WorkOwnerCandidatePage['next']) => call<WorkOwnerCandidatePage>('work_owner_candidates', { currentOwnerId: source, after })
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

test('交接后只向新负责人发布，跨项目不带原始委托文本或报告', async t => {
  const { source, target, project, plugins, conversations, faux, workId, deliver, review, replies } = await delegatedReview(t)
  const { id } = await conversations.createConversation({ title: 'New owner' })
  const group = await project('create', { name: '新项目' })
  await project('attach', { projectId: group.id, conversationId: id })
  await plugins.invokeAction(work, 'work_update', {
    workId, operation: 'takeover', requestId: 'transfer', expectedRevision: 1,
    expectedOwnerConversationId: source, expectedOwnerVersion: 0, conversationId: id, expectedOwnerScope: { pluginId: projects, id: group.id },
  }, {}, { surface: 'http', authKind: 'user' })
  faux.setResponses([review, fauxAssistantMessage('仅供内部查看')])
  assert.equal((await deliver()).recipientConversationId, id)
  await conversations.waitForIdle(id)
  assert.deepEqual(await replies(), [])
  assert.equal(conversations.getConversation(source).unread, false)
  assert.equal(conversations.getConversation(id).unread, true)
  assert.equal(await conversations.getLastAssistantText(id), `「委托工作」已完成并通过验收。[查看执行会话 #${target}](conversation:${target})`)
})

test('决策请求发出后生成失败，重启续跑保留用户消息和发布权限且不影响新报告', async t => {
  const { source, target, kernel, conversations, faux, workId, call } = await delegatedReview(t)
  faux.setResponses([fauxToolMsg('run_action', { actionId: `${work}.work_publish`, input: { workIds: [workId], needsUser: true } }),
    fauxAssistantMessage('内部文字', { stopReason: 'error', errorMessage: 'boom' })])
  await call('report', { workId, revision: 1, kind: 'blocked', summary: '需要用户选择环境' }, target)
  await conversations.waitForIdle(source)
  assert.equal(conversations.getConversation(source).status, 'error')
  const human = await conversations.submitInput(source, '下一问')
  assert.equal(human.status, 'accepted')
  await kernel.close()
  const restarted = await openMinimalRuntime([createCollaborationPlugin(), createProjectsPlugin(), createMemoryPlugin()], { dataDir: kernel.dataDir, t })
  const next = restarted.kernel.conversations
  assert.equal((await next.readQueuedInput(source, human.submissionId))?.mode, 'followUp')
  restarted.faux.setResponses([fauxAssistantMessage('请选择环境。', { stopReason: 'toolUse' }), fauxAssistantMessage('下一答'), fauxAssistantMessage('新回报的内部过程')])
  await next.continueConversation(source)
  await next.waitForIdle(source)
  const page = await next.getConversationDetail(source, { view: 'dialogue', turns: 2 })
  assert.deepEqual(page.entries.map(row => row.kind), ['pi.assistant', 'helmx.input', 'pi.assistant'])
  assert.equal(page.entries[0]?.replySource?.label, `工作回报 · #${target}`)
  assert.match(JSON.stringify(page.entries[0]), /请选择环境/)
  assert.equal((await next.waitForInput(source, human.submissionId)).text, '下一答')
  await restarted.kernel.plugins.invokeAction(work, 'report', { workId, revision: 1, kind: 'blocked', summary: '另一次临时阻塞' }, { conversationId: target })
  await next.waitForIdle(source)
  assert.deepEqual((await next.getConversationDetail(source, { view: 'dialogue', turns: 2 })).entries, page.entries)
})

test('请求发布后发生交接，原负责人的待决说明不再公开', async t => {
  const { source, target, plugins, conversations, faux, workId, call, replies } = await delegatedReview(t)
  const { id } = await conversations.createConversation({ title: 'New owner' })
  faux.setResponses([fauxToolMsg('run_action', { actionId: `${work}.work_publish`, input: { workIds: [workId], needsUser: true } }), async () => {
    assert.equal(conversations.getConversation(source).quiet, true)
    await plugins.invokeAction(work, 'work_update', {
      workId, operation: 'takeover', requestId: 'transfer', expectedRevision: 1,
      expectedOwnerConversationId: source, expectedOwnerVersion: 0, conversationId: id, expectedOwnerScope: null,
    }, {}, { surface: 'http', authKind: 'user' })
    return fauxAssistantMessage('已经失效的问题')
  }])
  await call('report', { workId, revision: 1, kind: 'blocked', summary: '需要选择环境' }, target)
  await conversations.waitForIdle(source)
  assert.deepEqual(await replies(), [])
  assert.equal(conversations.getConversation(source).unread, false)
})

test('内部子工作独立验收，显式发布也不能把过程变成用户消息', async t => {
  const { source, target, call, conversations, faux, plugins } = await fixture(t)
  const revision = () => plugins.getPublicDoc(work, 'revision').value as CollaborationRevision
  const parent = await call<{ workId: string }>('work_create', { title: '准备发布', text: '准备发布', requestId: 'prepare' }, source)
  faux.setResponses([fauxAssistantMessage('收到')])
  const { workId } = await call<DispatchReceipt>('dispatch', { targetConversationId: target, parentWorkId: parent.workId, text: '内部核查' }, source)
  await conversations.waitForIdle(target)
  const before = revision()
  faux.setResponses([async () => {
    const detail = await call<WorkDetail>('work_detail', { workId }, source)
    return reviewChange(workId, 'accept', { reportId: detail.reportId! })
  }, publishReview(workId), fauxAssistantMessage('只给上游看')])
  await call('report', { workId, revision: 1, kind: 'result', summary: '内部回执' }, target)
  await conversations.waitForIdle(source)
  assert.equal((await call<WorkPage>('work', { workId }, source)).items[0]?.phase, 'completed')
  const after = revision()
  assert.ok(after.recent.slice(before.revision - after.revision).includes(parent.workId))
  assert.deepEqual((await conversations.getConversationDetail(source, { view: 'dialogue' })).entries, [])
  assert.equal(conversations.getConversation(source).unread, false)
})

test('审核期间转出又转回不复用旧负责人版本验收', async t => {
  const { plugins, source, workId, review, deliver, conversations, call, replies, faux } = await delegatedReview(t)
  const next = (await conversations.createConversation({})).id
  const transfer = (from: number, to: number, expectedOwnerVersion: number) => plugins.invokeAction(work, 'work_update', {
    workId, operation: 'takeover', requestId: `move-${expectedOwnerVersion}`, expectedRevision: 1,
    expectedOwnerConversationId: from, expectedOwnerVersion, conversationId: to, expectedOwnerScope: null,
  }, {}, { surface: 'http', authKind: 'user' })
  faux.setResponses([async () => {
    await transfer(source, next, 0)
    await transfer(next, source, 1)
    return review()
  }, publishReview(workId), fauxAssistantMessage('过期验收')])
  await deliver()
  await conversations.waitForIdle(source)
  const [row] = (await call<WorkPage>('work', { workId }, source)).items
  assert.equal(row?.ownerVersion, 2)
  assert.equal(row?.phase, 'review')
  assert.deepEqual(await replies(), [])
  assert.equal(conversations.getConversation(source).unread, false)
})

test('显式发布后没有正文仍保留自动结论', async t => {
  const { source, conversations, faux, workId, review, deliver, replies } = await delegatedReview(t)
  faux.setResponses([review, publishReview(workId), fauxAssistantMessage(' ')])
  await deliver()
  await conversations.waitForIdle(source)
  assert.equal((await replies()).length, 1)
  assert.match((await replies())[0]!, /核对构建设置.*通过验收/)
  assert.equal(conversations.getConversation(source).unread, true)
})

test('需要用户决定时发布具体问题，自动返工与迟到回报保持安静', async t => {
  const { source, target, conversations, faux, workId, call, replies } = await delegatedReview(t)
  const ask = '缺少目标系统，请确认要检查 Linux 还是 Windows。'
  faux.setResponses([fauxToolMsg('run_action', { actionId: `${work}.work_publish`, input: { workIds: [workId], needsUser: true } }), fauxAssistantMessage(ask)])
  await call('report', { workId, revision: 1, kind: 'blocked', summary: '内部环境说明' }, target)
  await conversations.waitForIdle(source)
  assert.deepEqual(await replies(), [ask])
  await conversations.updateConversation(source, { unread: false })
  faux.setResponses([reviewChange(workId, 'amend', { text: '补齐验证' }), fauxAssistantMessage('继续核对'), fauxAssistantMessage('重查')])
  await call('report', { workId, revision: 1, kind: 'result', summary: '仍然缺少验证' }, target)
  await conversations.waitForIdle(source)
  await conversations.waitForIdle(target)
  const late = await call<ReportOutput>('report', { workId, revision: 1, kind: 'result', summary: '旧版本的迟到回报' }, target)
  assert.equal(late.delivery, 'stored')
  assert.deepEqual(await replies(), [ask])
  assert.equal(conversations.getConversation(source).unread, false)
})

test('执行方已有审批时，沿用原请求且负责人不重复提醒', async t => {
  const { kernel, plugins, conversations, source, target, faux, call } = await fixture(t)
  const started = deferred(), release = deferred()
  faux.setResponses([async () => { started.resolve(); await release.promise; return fauxAssistantMessage('已处理') }])
  const { workId } = await plugins.invokeAction(work, 'dispatch', { targetConversationId: target, text: '审批测试' },
    { conversationId: source }, { surface: 'http', authKind: 'user' }) as DispatchReceipt
  await started.promise
  const ask = kernel.asks.createAsk({ id: 'original', conversationId: target, title: '允许执行？', kind: 'approval', inputSchema: { type: 'object' } })
  try {
    const read = async () => await call<WorkDetail>('work_detail', { workId }, source)
    await waitFor(async () => (await read()).reports[0]?.delivery === 'stored')
    const task = await read()
    assert.equal(task.reports[0]?.automaticAsk, true)
    assert.equal(task.ask?.askId, 'original')
    assert.equal(conversations.getConversation(source).completionSeq, 0)
    assert.equal(conversations.getConversation(source).unread, false)
  } finally {
    release.resolve()
    await kernel.asks.cancelAsk('original')
    await ask
  }
  await conversations.waitForIdle(target)
})

test('批量审核前用户插话，两个验收和显式发布仍属于同一个静默回合', async t => {
  const { plugins, source, target, call, conversations, faux, workId, replies, deliver } = await delegatedReview(t)
  faux.setResponses([fauxAssistantMessage('收到')])
  const { workId: second } = await plugins.invokeAction(work, 'dispatch', { targetConversationId: target, text: '核对测试', requestId: 'tests' },
    { conversationId: source }, { surface: 'http', authKind: 'user' }) as DispatchReceipt
  await conversations.waitForIdle(target)
  const started = deferred(), release = deferred(), reviewing = deferred(), proceed = deferred()
  t.onTestFinished(() => { release.resolve(); proceed.resolve() })
  faux.setResponses([async () => { started.resolve(); await release.promise; return fauxAssistantMessage('上一条答复') }])
  await conversations.submitInput(source, '前一个问题')
  await started.promise
  const a = await deliver()
  const b = await call<ReportOutput>('report', { workId: second, revision: 1, kind: 'result', summary: '内部报告' }, target)
  faux.appendResponses([
    async () => { reviewing.resolve(); await proceed.promise; return fauxToolMsg('run_action', { discover: true }) },
    reviewChange(workId, 'accept', { reportId: a.reportId }), reviewChange(second, 'accept', { reportId: b.reportId }),
    publishReview(workId, second), fauxAssistantMessage('两项检查通过。'), fauxAssistantMessage('另一个问题的答复。'),
  ])
  release.resolve()
  await reviewing.promise
  const human = await conversations.submitInput(source, '另一个问题', { whenBusy: 'steer', requestId: 'independent' })
  proceed.resolve()
  await conversations.waitForIdle(source)
  const full = (await conversations.getConversationDetail(source)).entries
  const result = full.filter(e => e.kind === 'pi.tool-result').at(-1)!
  assert.doesNotMatch(JSON.stringify(result), /No current model turn to publish/)
  assert.match(JSON.stringify(result), /published/)
  assert.deepEqual(await replies(), ['上一条答复', '两项检查通过。', '另一个问题的答复。'])
  const { entries } = await conversations.getConversationDetail(source, { view: 'dialogue', turns: 2 })
  assert.deepEqual(entries.map(e => [e.kind, e.readingTurnId]), [['pi.assistant', entries[0]!.id], ['helmx.input', entries[1]!.id], ['pi.assistant', entries[1]!.id]])
  assert.equal(entries[0]!.replySource?.label, '工作回报')
  assert.equal(entries[2]!.replySource, undefined)
  assert.equal((await conversations.getConversationSubmission(source, 'independent'))?.id, human.status === 'accepted' ? human.submissionId : undefined)
})
