import assert from 'node:assert/strict'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, HelmxError, type PluginContextResolver } from '@helmx/protocol'
import { test, vi, type TestContext } from 'vitest'
import { createProjectsPlugin } from '../src/projects.js'
import { DEFAULT_PROJECT_ID, PROJECTS_PLUGIN_ID } from '../src/projects/contracts.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { createCollaborationPlugin } from '../src/collaboration.js'
import type { MessagePage, MessageReceipt } from '../src/collaboration/message-contracts.js'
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
  const { kernel, faux } = await openMinimalRuntime([createProjectsPlugin(), createWorkflowPlugin()], { t })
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

test('转发的消息引用只触发审批，拒绝后不产生运行', async t => {
  const { kernel, conversations, newConversation, faux, modelCall, onlyAsk, answer, runs } = await fixture(t)
  for (const surface of ['native', 'run_graph', 'run'] as const) {
    const id = await newConversation()
    faux.setResponses([modelCall(surface, { name: 'alpha' }), fauxAssistantMessage('未启动')])
    await conversations.submitInput(id, '请检查引用的流程', { origin: 'agent', references: [alpha], requestId: 'forwarded' })
    const ask = await onlyAsk(id)
    assert.deepEqual(await runs(id), [])
    await assertRejectsCode(() => kernel.plugins.invokeAction('core:asks', 'answer', { id: ask.id, decision: 'run', answers: {} },
      { conversationId: id }, { surface: 'http', authKind: 'process' }), 'self_mutation_forbidden')
    await answer(ask, 'reject')
    await conversations.waitForIdle(id)
    assert.deepEqual(await runs(id), [])
  }
})

test('消息所附工作流在原生和 Action 启动时要求真实审批，取消、源码变更和进程拒绝均不执行', async t => {
  const { kernel, faux, action, asks, conversations, newConversation, runs, onlyAsk, answer, modelCall } = await fixture(t)
  await kernel.plugins.register(createCollaborationPlugin())
  kernel.refreshPluginTools()
  const sourceConversationId = await newConversation()
  for (const surface of ['native', 'run_graph', 'run'] as const) {
    faux.setResponses([
      modelCall(surface, { name: 'alpha', ...(surface === 'run' ? { wait: true } : { background: false }) }),
      fauxAssistantMessage('Finished.'),
    ])
    const { targetConversationId: id, inputId } = await kernel.plugins.invokeAction('builtin:collaboration', 'send', {
      sourceConversationId, requestId: surface, text: 'Run the selected workflow.', references: [alpha],
    }, {}, { surface: 'http', authKind: 'user' }) as MessageReceipt
    const ask = await onlyAsk(id)
    assert.deepEqual(await runs(id), [])
    assert.deepEqual(asks.listPendingByConversation(sourceConversationId), [])
    if (surface === 'native') await asks.cancelAsk(ask.id)
    else {
      if (surface === 'run_graph') await action('save', { script: scriptFor('alpha', 'return "updated"'), overwrite: true })
      await answer(ask, 'run')
    }
    await conversations.waitForIdle(id)
    assert.deepEqual(asks.listPendingByConversation(id), [])
    assert.ok(inputId)
    assert.deepEqual((await runs(id)).map(r => [r.savedName, r.status, r.source?.conversationId, r.source?.inputId]),
      surface === 'run' ? [['alpha', 'completed', id, inputId]] : [])
  }
  const id = await newConversation()
  const pending = kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', { reference: 'alpha', wait: true },
    { conversationId: id }, { surface: 'http', authKind: 'process' })
  const refused = assertRejectsCode(() => pending, 'workflow_approval_not_granted')
  await waitFor(() => asks.listPendingByConversation(id).length === 1)
  await answer(asks.listPendingByConversation(id)[0]!, 'reject')
  await refused
  assert.deepEqual(await runs(id), [])
})

test('追加消息携带新工作流引用，收件方当轮按名称和后续回合按引用启动均须审批', async t => {
  const { kernel, conversations, newConversation, faux, modelCall, submitRun, onlyAsk, answer, runs } = await fixture(t)
  const { plugins } = kernel
  await plugins.register(createCollaborationPlugin())
  kernel.refreshPluginTools()
  const sourceConversationId = await newConversation()
  const send = (input: object) => plugins.invokeAction('builtin:collaboration', 'send', { sourceConversationId, ...input },
    {}, { surface: 'http', authKind: 'user' }) as Promise<MessageReceipt>
  faux.setResponses([fauxAssistantMessage('Ready.')])
  const { messageId, targetConversationId: id } = await send({ text: '审查发布流程', requestId: 'new' })
  await conversations.waitForIdle(id)
  faux.setResponses([modelCall('native', { name: 'alpha', background: false }), fauxAssistantMessage('Stopped.')])
  const appended = await send({ intent: 'append', replyTo: messageId, expectedScope: { pluginId: PROJECTS_PLUGIN_ID, id: DEFAULT_PROJECT_ID }, text: '补充工作流预检', references: [alpha], requestId: 'change' })
  assert.equal(appended.rootMessageId, messageId)
  assert.equal(appended.targetConversationId, id)
  const page = await plugins.invokeAction('builtin:collaboration', 'messages', { conversationId: id, replyTo: messageId }) as MessagePage
  assert.deepEqual(page.items.map(item => [item.messageId, item.references?.map(r => r.id)]), [[appended.messageId, ['alpha']]])
  for (const turn of ['append', 'later']) {
    if (turn === 'later') await submitRun(id, 'native', { reference: 'alpha', background: false }, [])
    const ask = await onlyAsk(id)
    assert.deepEqual(await runs(id), [])
    await answer(ask, 'reject')
    await conversations.waitForIdle(id)
    assert.deepEqual(await runs(id), [])
  }
})

test('跨项目分享工作流后，重载协作并追加原引用仍须审批，拒绝后零执行', async t => {
  const { kernel, conversations, newConversation, faux, modelCall, onlyAsk, answer, runs } = await fixture(t)
  const { plugins } = kernel
  await plugins.register(createCollaborationPlugin())
  kernel.refreshPluginTools()
  const source = await newConversation()
  const { id } = await plugins.invokeAction(PROJECTS_PLUGIN_ID, 'create', { name: 'Review' }) as { id: string }
  faux.setResponses([fauxAssistantMessage('Waiting for launch instructions.')])
  const { messageId, targetConversationId: worker } = await plugins.invokeAction('builtin:collaboration', 'send', {
    targetScope: { pluginId: PROJECTS_PLUGIN_ID, id }, requestId: 'share',
    sourceConversationId: source, text: 'Review the workflow', references: [alpha],
  }, {}, { surface: 'http', authKind: 'user' }) as MessageReceipt
  await conversations.waitForIdle(worker)
  await waitFor(async () => {
    try { await plugins.disable('builtin:collaboration'); return true }
    catch (error) { if (error instanceof HelmxError && error.code === 'plugin_has_live_tasks') return false; throw error }
  })
  await plugins.enable('builtin:collaboration')
  kernel.refreshPluginTools()
  const page = await plugins.invokeAction('builtin:collaboration', 'messages', { conversationId: worker, messageId }) as MessagePage
  const references = page.items[0]?.references
  assert.deepEqual(references?.map(r => r.id), ['alpha'])
  faux.setResponses([modelCall('run_graph', { name: 'alpha', background: false }), fauxAssistantMessage('Stopped.')])
  await plugins.invokeAction('builtin:collaboration', 'send', {
    sourceConversationId: source, intent: 'append', replyTo: messageId, expectedScope: { pluginId: PROJECTS_PLUGIN_ID, id: DEFAULT_PROJECT_ID }, requestId: 'launch',
    text: 'Run the shared workflow', references,
  }, {}, { surface: 'http', authKind: 'user' })
  const approval = await onlyAsk(worker)
  assert.deepEqual(await runs(worker), [])
  await answer(approval, 'reject')
  await conversations.waitForIdle(worker)
  assert.deepEqual(await runs(worker), [])
})
