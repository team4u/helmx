import assert from 'node:assert/strict'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, type PluginContextResolver } from '@helmx/protocol'
import { test, vi, type TestContext } from 'vitest'
import { createCollaborationPlugin } from '../src/collaboration.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, WORK_BINDING_CAPABILITY_ID, type ConversationActivityCapability, type WorkBindingCapability, type WorkflowRunSummary } from '../src/contracts.js'
import { WORKFLOW_PLUGIN_ID, workflowReference } from '../src/workflow/reference-model.js'
import { readPersistedDetail } from './helpers/workflow-recovery-harness.js'
import { assertRejectsCode, fauxToolMsg, openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'

const alpha = workflowReference('alpha')
const beta = workflowReference('beta')
const definitions = [alpha, beta]
const scriptFor = (name: string, result = 'return args') => `export const meta = {
  name: "${name}",
  description: "Synthetic ${name} description",
  whenToUse: "Test fixture only",
  inputSchema: {
    type: "object",
    properties: { region: { type: "string", default: "staging" }, count: { type: "integer", minimum: 1, default: 2 } },
    additionalProperties: false,
  },
}
${result}`

async function fixture(t: TestContext) {
  const { kernel, faux } = await openMinimalRuntime([createWorkflowPlugin()], { t })
  const { plugins, asks, conversations } = kernel
  const action = (id: string, input: Record<string, unknown>) => plugins.invokeAction(WORKFLOW_PLUGIN_ID, id, input)
  for (const { id } of definitions) await action('save', { script: scriptFor(id) })
  const newConversation = async () => (await conversations.createConversation({ title: 'Workflow references', ownedBy: 'human' })).id
  const runs = async (conversationId?: number) => ((await action('runs', conversationId === undefined ? {} : { conversationId })) as { runs: WorkflowRunSummary[] }).runs
  const inspect = async (id: string) => ((await action('inspect', { runId: id })) as { run: WorkflowRunSummary }).run
  const onlyAsk = async (id: number) => {
    await waitFor(() => asks.listPendingByConversation(id).length === 1 && conversations.getConversation(id).status === 'blocked')
    const ask = asks.listPendingByConversation(id)[0]!
    assert.equal(ask.kind, 'approval')
    assert.equal(ask.ownerPluginId, WORKFLOW_PLUGIN_ID)
    assert.deepEqual(ask.decisions?.map(({ value }) => value), ['run', 'reject'])
    return ask
  }
  const answer = (ask: Awaited<ReturnType<typeof onlyAsk>>, decision: 'run' | 'reject', answers: Record<string, unknown> = {}) =>
    kernel.plugins.invokeAction('core:asks', 'answer', { id: ask.id, decision, answers, expectedStateSeq: ask.expectedStateSeq })
  const modelCall = (surface: 'run' | 'run_graph' | 'native', input: Record<string, unknown>) => surface === 'native'
    ? fauxToolMsg('SubagentWorkflow', input)
    : fauxToolMsg('run_action', { actionId: `${WORKFLOW_PLUGIN_ID}.${surface}`, input })
  const submitRun = async (id: number, surface: 'run' | 'run_graph' | 'native', input: Record<string, unknown>, references = definitions) => {
    faux.setResponses([modelCall(surface, input), fauxAssistantMessage('Synthetic turn finished.')])
    await conversations.submitInput(id, 'Run the selected fixture with these parameters.', { references })
  }
  return { kernel, faux, action, asks, conversations, newConversation, runs, inspect, onlyAsk, answer, submitRun, modelCall }
}

test('resolves multiple references as read-only context, bounds metadata, and drops the contribution on disable', async (t) => {
  const { kernel, faux, conversations, action, asks, runs, newConversation } = await fixture(t)
  const id = await newConversation()
  let prompt = ''
  faux.setResponses([({ messages }) => {
    prompt = JSON.stringify(messages)
    return fauxAssistantMessage('Here are the differences.')
  }])
  await conversations.submitInput(id, '', { references: definitions })
  await conversations.waitForIdle(id)
  for (const text of ['Name: alpha', 'Name: beta', 'Synthetic alpha description', 'Test fixture only', 'Input Schema:', 'builtin:workflow.get']) {
    assert.ok(prompt.includes(text), text)
  }
  assert.doesNotMatch(prompt, /export const meta|return args/)
  assert.deepEqual([await runs(), asks.listAsks()], [[], []])

  const resolver = kernel.plugins.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID)
    .find((candidate) => candidate.pluginId === WORKFLOW_PLUGIN_ID)!.impl
  const tiny = await resolver.resolve({ purpose: 'input', reference: alpha, conversation: conversations.getConversation(id), maxBytes: 24 })
  assert.equal(tiny.content, 'Name: alpha')
  assert.ok(tiny.totalBytes! > 24)
  assert.match(tiny.readMoreHint ?? '', /builtin:workflow.get/)

  await kernel.plugins.disable(WORKFLOW_PLUGIN_ID)
  assert.equal(kernel.plugins.listUi().some((item) => item.pluginId === WORKFLOW_PLUGIN_ID), false)
  await assertRejectsCode(() => action('complete_workflows', { query: 'alpha' }), 'plugin_disabled')
  await assertRejectsCode(() => conversations.submitInput(id, 'Compare the definitions', { references: definitions }), 'reference_provider_unavailable')
})

test('selecting a standalone environment cannot silently discard a workflow reference approval', async t => {
  const { conversations, runs, newConversation, submitRun } = await fixture(t)
  for (const input of [{ name: 'alpha', standalone: true }, { name: 'alpha', nodeId: 'local' }]) {
    const id = await newConversation()
    await submitRun(id, 'run', input, [alpha])
    await conversations.waitForIdle(id)
    const { entries } = await conversations.getConversationDetail(id, { limit: 20 })
    const result = entries.find(entry => entry.kind === 'pi.tool-result')
    assert.match(JSON.stringify(result?.model), /引用的工作流须绑定会话/)
  }
  assert.deepEqual(await runs(), [])
})

test('cross-conversation approval stays with the requester and names the execution target', async t => {
  const { kernel, newConversation, submitRun, onlyAsk, answer, conversations, runs } = await fixture(t)
  const caller = await newConversation(), target = await newConversation()
  await submitRun(caller, 'run_graph', { name: 'alpha', conversationId: target, background: false }, [alpha])
  const ask = await onlyAsk(caller)
  assert.ok((ask.description as { en: string }).en.includes(`#${target} `))
  await assertRejectsCode(() => kernel.plugins.invokeAction('core:asks', 'answer', { id: ask.id, decision: 'run', answers: {} },
    { conversationId: caller }, { surface: 'run_action' }), 'self_mutation_forbidden', 409)
  await answer(ask, 'run')
  await conversations.waitForIdle(caller)
  assert.deepEqual((await runs()).map(run => run.conversationId), [target])
})

test('run, run_graph and the native tool all execute the edited and defaulted approval snapshot', async (t) => {
  const { kernel, action, asks, conversations, newConversation, runs, onlyAsk, answer, submitRun } = await fixture(t)
  for (const [surface, name] of [['run', 'alpha'], ['run_graph', 'beta'], ['native', 'alpha']] as const) {
    const id = await newConversation()
    await submitRun(id, surface, { name, args: { count: 3 }, ...(surface === 'run' ? { wait: true } : { background: false }) })
    const ask = await onlyAsk(id)
    assert.deepEqual(ask.title, { en: `Run workflow ${name}`, 'zh-CN': `运行工作流 ${name}` })
    const target = conversations.getConversation(id)
    const description = (ask.description as { en: string }).en
    assert.equal(description, `Target ${target.nodeId ?? 'local'}:${target.cwd} (${target.profileId})`)
    assert.deepEqual(ask.initialValues, { count: 3, region: 'staging' })
    const confirmedArgs = { count: 4, region: 'staging' }
    assert.deepEqual(await runs(id), [])
    await assertRejectsCode(() => kernel.plugins.invokeAction('core:asks', 'answer', { id: ask.id, decision: 'run', answers: { count: 4 } },
      { conversationId: id }, { surface: 'run_action' }), 'self_mutation_forbidden')
    await answer(ask, 'run', { count: 4 })
    await conversations.waitForIdle(id)
    const launched = await runs(id)
    assert.equal(launched.length, 1)
    const { run } = (await action('inspect', { runId: launched[0]!.id })) as { run: WorkflowRunSummary }
    assert.deepEqual([run.savedName, run.status, run.result], [name, 'completed', confirmedArgs])
    const snapshot = readPersistedDetail(kernel.dataDir, run.id)
    assert.deepEqual([snapshot.script, snapshot.args], [scriptFor(name), confirmedArgs])
    assert.equal(asks.listAsks({ conversationId: id }).length, 1)
  }
})

test('approval cancellation, rejection, expiry, source replacement and abort never start a run', async (t) => {
  const { action, asks, conversations, newConversation, runs, onlyAsk, answer, submitRun } = await fixture(t)
  for (const outcome of ['cancel', 'reject', 'expire', 'overwrite', 'abort'] as const) {
    const id = await newConversation()
    const clock = new AbortController()
    const nativeTimeout = AbortSignal.timeout
    const timeout = outcome === 'expire' ? vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
      ms === 600_000 ? clock.signal : nativeTimeout(ms),
    ) : undefined
    try {
      await submitRun(id, 'native', { name: 'alpha', background: false })
      const ask = await onlyAsk(id)
      if (outcome === 'cancel') await asks.cancelAsk(ask.id)
      if (outcome === 'reject') await answer(ask, 'reject')
      if (outcome === 'expire') clock.abort()
      if (outcome === 'overwrite') {
        await action('save', { script: scriptFor('alpha', 'return "updated"'), overwrite: true })
        await answer(ask, 'run')
      }
      if (outcome === 'abort') await conversations.abortConversation(id)
      await conversations.waitForIdle(id)
      assert.deepEqual(await runs(id), [], outcome)
      assert.deepEqual(asks.listPendingByConversation(id), [], outcome)
    } finally {
      timeout?.mockRestore()
    }
  }

  const id = await newConversation()
  await submitRun(id, 'native', { script: scriptFor('alpha', 'return "changed inline copy"'), background: false })
  await conversations.waitForIdle(id)
  assert.deepEqual([await runs(id), asks.listAsks({ conversationId: id })], [[], []])
})

test('a schema approval accepts a partial draft and retains the request after an invalid submission', async (t) => {
  const { action, asks, conversations, newConversation, runs, inspect, onlyAsk, answer, submitRun } = await fixture(t)
  await action('save', { script: `export const meta = {
    name: 'alpha', description: 'Required input fixture', inputSchema: {
      type: 'object', properties: { region: { type: 'string', minLength: 1 }, count: { type: 'integer', minimum: 1, default: 2 } },
      required: ['region'], additionalProperties: false,
    },
  }
return args`, overwrite: true })
  const id = await newConversation()
  await submitRun(id, 'run', { name: 'alpha', wait: true })
  const ask = await onlyAsk(id)
  assert.deepEqual(ask.initialValues, { count: 2 })
  await assertRejectsCode(() => answer(ask, 'run', { count: -1 }), 'validation_error')
  assert.equal(asks.listPendingByConversation(id)[0]?.id, ask.id)
  assert.deepEqual(await runs(id), [])
  await answer(ask, 'run', { region: 'dev', count: 5 })
  await conversations.waitForIdle(id)
  const approved = await inspect((await runs(id))[0]!.id)
  assert.deepEqual([approved.status, approved.result], ['completed', { region: 'dev', count: 5 }])

  const rejectId = await newConversation()
  await submitRun(rejectId, 'run', { name: 'alpha' })
  await answer(await onlyAsk(rejectId), 'reject')
  await conversations.waitForIdle(rejectId)
  assert.deepEqual(await runs(rejectId), [])
})

test('approved and standalone runs fill defaults from the same local schema references', async (t) => {
  const { action, conversations, newConversation, runs, inspect, onlyAsk, answer, submitRun } = await fixture(t)
  await action('save', { script: `export const meta = {
    name: 'alpha', description: 'Local schema reference fixture', inputSchema: {
      type: 'object', $defs: { count: { type: 'integer', default: 3 } },
      properties: { count: { $ref: '#/$defs/count' } }, required: ['count'], additionalProperties: false,
    },
  }\nreturn args`, overwrite: true })
  const id = await newConversation()
  await submitRun(id, 'run', { reference: 'alpha', wait: true })
  const ask = await onlyAsk(id)
  assert.deepEqual(ask.initialValues, { count: 3 })
  await answer(ask, 'run')
  await conversations.waitForIdle(id)
  const approved = await inspect((await runs(id))[0]!.id)
  const standalone = (await action('run', { name: 'alpha', wait: true })) as { run: WorkflowRunSummary }
  assert.deepEqual([approved.result, standalone.run.result], [{ count: 3 }, { count: 3 }])
})

test('a workflow without an input schema preserves non-object arguments in approval', async (t) => {
  const { action, conversations, newConversation, runs, inspect, onlyAsk, answer, submitRun } = await fixture(t)
  await action('save', { script: 'export const meta = { name: "alpha", description: "JSON argument fixture" }\nreturn args', overwrite: true })
  const id = await newConversation()
  await submitRun(id, 'run', { name: 'alpha', args: [1, false], wait: true })
  const ask = await onlyAsk(id)
  assert.deepEqual(ask.initialValues, { args: [1, false] })
  await answer(ask, 'run', { args: [3, true] })
  await conversations.waitForIdle(id)
  const approved = await inspect((await runs(id))[0]!.id)
  assert.deepEqual([approved.status, approved.result], ['completed', [3, true]])
})

test('current references do not block unrelated launches, and an earlier reference can be selected explicitly', async (t) => {
  const { action, asks, conversations, newConversation, runs, onlyAsk, answer, submitRun } = await fixture(t)
  const id = await newConversation()
  await submitRun(id, 'native', { name: 'beta', background: false }, [alpha])
  await conversations.waitForIdle(id)
  assert.deepEqual((await runs(id)).map((run) => run.savedName), ['beta'])
  assert.deepEqual(asks.listAsks(), [])

  await submitRun(id, 'run_graph', { reference: 'alpha', background: false }, [])
  const ask = await onlyAsk(id)
  await answer(ask, 'run')
  await conversations.waitForIdle(id)
  assert.deepEqual((await runs(id)).map((run) => run.savedName).sort(), ['alpha', 'beta'])

  const standalone = (await action('run', { name: 'alpha', wait: true })) as { run: WorkflowRunSummary }
  assert.equal(standalone.run.status, 'completed')
  assert.equal(standalone.run.conversationId, undefined)
  assert.equal(asks.listAsks().length, 1)
})

test('referencing an updated saved workflow does not reapprove a checkpoint with its original snapshot', async (t) => {
  const { kernel, action, asks, conversations, newConversation, runs, onlyAsk, answer, submitRun } = await fixture(t)
  const original = scriptFor('alpha', 'throw new Error("Original snapshot")')
  await action('save', { script: original, overwrite: true })
  const id = await newConversation()
  await submitRun(id, 'run', { name: 'alpha', wait: true })
  await answer(await onlyAsk(id), 'run')
  await conversations.waitForIdle(id)
  const [prior] = await runs(id)
  assert.ok(prior)
  assert.equal(prior.status, 'failed')

  await action('save', { script: scriptFor('alpha', 'return "Updated version"'), overwrite: true })
  await submitRun(id, 'run', { resumeFromRunId: prior.id, wait: true }, [alpha])
  await waitFor(async () => asks.listPendingByConversation(id).length > 0 || (await runs(id)).length === 2)
  assert.deepEqual(asks.listPendingByConversation(id), [])
  await conversations.waitForIdle(id)
  const resumed = (await runs(id)).find((run) => run.id !== prior.id)!
  assert.equal(resumed.status, 'failed')
  assert.match(resumed.error ?? '', /Original snapshot/)
  assert.equal(readPersistedDetail(kernel.dataDir, resumed.id).script, original)
})

test('a pending approval leaves an unrelated scoped process launch free to complete', async (t) => {
  const { kernel, asks, conversations, newConversation, runs, onlyAsk, submitRun } = await fixture(t)
  const id = await newConversation()
  await submitRun(id, 'run', { name: 'alpha', wait: true }, [alpha])
  const ask = await onlyAsk(id)

  await assertRejectsCode(() => kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run_graph', { name: 'alpha' },
    { conversationId: id }, { surface: 'http', authKind: 'process' }), 'duplicate_workflow_call')
  await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', { name: 'beta', wait: true },
    { conversationId: id }, { surface: 'http', authKind: 'process' })
  assert.deepEqual((await runs(id)).map((run) => [run.savedName, run.status]), [['beta', 'completed']])
  assert.equal(asks.listPendingByConversation(id)[0]?.id, ask.id)

  await asks.cancelAsk(ask.id)
  await conversations.waitForIdle(id)
  assert.deepEqual((await runs(id)).map((run) => run.savedName), ['beta'])
})

test('委托工作引用在原生、Action 和进程启动时要求真实审批，撤销或修订后不能启动', async t => {
  const { kernel, asks, conversations, newConversation, runs, onlyAsk, answer, submitRun } = await fixture(t)
  const workId = 'c'.repeat(32)
  let revision = 1
  await kernel.plugins.register({ id: 'test:binding', name: 'binding', definePlugin(ctx) {
    ctx.provide<WorkBindingCapability>(WORK_BINDING_CAPABILITY_ID, {
      settlement: () => 'direct',
      resolve: () => ({ workId, revision, references: [alpha] }),
    })
  } })
  const activity = kernel.plugins.consumeCapability<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)[0]!.impl
  for (const surface of ['native', 'run_graph', 'run'] as const) {
    const id = await newConversation()
    await submitRun(id, surface, { name: 'alpha', workId, ...(surface === 'run' ? { wait: true } : { background: false }) }, [])
    const ask = await onlyAsk(id)
    assert.deepEqual(await runs(id), [])
    await activity.abortWork!(workId, revision + 1)
    assert.equal(asks.listPendingByConversation(id)[0]?.id, ask.id)
    if (surface === 'native') await activity.abortWork!(workId, revision)
    else {
      if (surface === 'run_graph') revision++
      await answer(ask, 'run')
    }
    await conversations.waitForIdle(id)
    assert.deepEqual(asks.listPendingByConversation(id), [])
    assert.deepEqual((await runs(id)).map(r => [r.workId, r.revision, r.status]), surface === 'run' ? [[workId, revision, 'completed']] : [])
  }
  const id = await newConversation()
  const pending = kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', { name: 'alpha', wait: true },
    { conversationId: id }, { surface: 'http', authKind: 'process' })
  const refused = assertRejectsCode(() => pending, 'workflow_approval_not_granted')
  await waitFor(() => asks.listPendingByConversation(id).length === 1)
  await answer(asks.listPendingByConversation(id)[0]!, 'reject')
  await refused
  assert.deepEqual(await runs(id), [])
})

test('工作修订时新引用的工作流跨回合传递审批要求，拒绝后不产生运行', async t => {
  const {kernel,conversations,newConversation,faux,submitRun,onlyAsk,answer,runs} = await fixture(t)
  await kernel.plugins.register(createCollaborationPlugin())
  kernel.refreshPluginTools()
  const id = await newConversation()
  const local = await kernel.plugins.invokeAction('builtin:collaboration','work_create',{conversationId:id,text:'审查发布流程',title:'发布预检',requestId:'new'}) as {workId:string}
  faux.setResponses([fauxToolMsg('run_action',{actionId:'builtin:collaboration.work_update',input:{workId:local.workId,expectedOwnerVersion: 0, expectedRevision:1,operation:'amend',text:'补充工作流预检',requestId:'change'}}),fauxAssistantMessage('已更新')])
  await conversations.submitInput(id,'请先用选定流程预检。',{references:[alpha]})
  await conversations.waitForIdle(id)
  const binding = kernel.plugins.consumeCapability<WorkBindingCapability>(WORK_BINDING_CAPABILITY_ID)[0]!.impl.resolve(id,local.workId)!
  assert.equal(binding.revision,2)
  assert.deepEqual(binding.references?.map(r => r.id),['alpha'])
  await submitRun(id,'native',{workId:local.workId,name:'alpha',background:false},[])
  const ask = await onlyAsk(id)
  assert.equal((await runs(id)).length,0)
  await answer(ask,'reject')
  await conversations.waitForIdle(id)
  assert.equal((await runs(id)).length,0)
})

test('用户跨项目分享工作流后，重载协作仍需审批按名称启动，拒绝后零执行', async t => {
  const { kernel, conversations, newConversation, faux, submitRun, onlyAsk, answer, runs } = await fixture(t)
  const { createProjectsPlugin, PROJECTS_PLUGIN_ID } = await import('../src/projects.js')
  const { plugins } = kernel
  await plugins.register(createProjectsPlugin())
  await plugins.register(createCollaborationPlugin())
  kernel.refreshPluginTools()
  const source = await newConversation()
  const { id } = await plugins.invokeAction(PROJECTS_PLUGIN_ID, 'create', { name: 'Review' }) as { id: string }
  faux.setResponses([fauxAssistantMessage('Waiting for launch instructions.')])
  const { workId, targetConversationId: worker } = await plugins.invokeAction('builtin:collaboration', 'dispatch', {
    targetScope: { pluginId: PROJECTS_PLUGIN_ID, id }, requestId: 'share',
    sourceConversationId: source, text: 'Review the workflow', references: [alpha],
  }, {}, { surface: 'http', authKind: 'user' }) as { workId: string; targetConversationId: number }
  await conversations.waitForIdle(worker)
  await plugins.disable('builtin:collaboration')
  await plugins.enable('builtin:collaboration')
  kernel.refreshPluginTools()
  const binding = plugins.consumeCapability<WorkBindingCapability>(WORK_BINDING_CAPABILITY_ID)[0]!.impl.resolve(worker, workId)!
  assert.deepEqual(binding.references?.map(r => r.id), ['alpha'])
  await submitRun(worker, 'run_graph', { name: 'alpha', workId, background: false }, [])
  const approval = await onlyAsk(worker)
  assert.deepEqual(await runs(worker), [])
  await answer(approval, 'reject')
  await conversations.waitForIdle(worker)
  assert.deepEqual(await runs(worker), [])
})
