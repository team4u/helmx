import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { PluginDefinition } from '@helmx/protocol'
import { startHub } from '@helmx/hub-http'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { openHelmxApp } from './helpers/hub-app-harness.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { deferred, fauxToolMsg, waitFor } from './helpers/plugin-test-env.js'
import { readPersistedHeader } from './helpers/workflow-recovery-harness.js'

const ROOT_CONV = 1 as const
const META = (name: string) => `export const meta = { name: "${name}", description: "d" }\n`

async function makeWfEnv(t: TestContext) {
  const { dataDir, faux, kernel } = await openHelmxApp({ t, prefix: 'helmx-wf-e2e-', builtinFactories: [createWorkflowPlugin] })
  const echoCalls: string[] = []
  await kernel.plugins.register({
    id: 'test:probe', name: '工作流探针',
    definePlugin(ctx) {
      ctx.action<{ text: string }, { echoed: string }>({
        id: 'echo', description: '回显', cli: { command: ['probe', 'echo'] },
        inputSchema: { type: 'object', properties: { text: { type: 'string', minLength: 1 } }, required: ['text'], additionalProperties: false },
        outputSchema: { type: 'object', properties: { echoed: { type: 'string' } }, required: ['echoed'], additionalProperties: false },
        handler: (input) => { echoCalls.push(input.text); return { echoed: input.text } },
      })
    },
  } satisfies PluginDefinition)
  return {
    dataDir, faux, kernel, echoCalls,
    runWorkflow: (request: Record<string, unknown>) =>
      kernel.plugins.invokeAction('builtin:workflow', 'run', request) as Promise<{ run: WorkflowRunSummary }>,
    inspectRun: (runId: string) =>
      kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId }) as Promise<{ run: WorkflowRunSummary }>,
  }
}

test('工作流1: agent schema/gate 真链路——原生 spawn + StructuredOutput 自愈 + gate 只跑一次 + resume 前缀命中不重跑', async (t) => {
  const env = await makeWfEnv(t)
  const gateCmd = `printf x >> gate-runs && [ "$(cat gate-runs | wc -c)" -ge 1 ]`
  const script = `${META('e2e-agent')}return await agent("提取数字", { schema: { type: "object", properties: { answer: { type: "number" } }, required: ["answer"], additionalProperties: false }, gate: ${JSON.stringify(gateCmd)} })`
  const STRUCTURED = { answer: 42 }
  env.faux.setResponses([fauxToolMsg('register_structured_output', { output: STRUCTURED }), fauxAssistantMessage('已提交结构化结果')])

  const { run: started } = await env.runWorkflow({ script, conversationId: ROOT_CONV, wait: true })
  assert.ok(started.id.startsWith('wf_'))
  assert.deepEqual(started.result, STRUCTURED)
  assert.equal(started.status, 'completed', started.error ?? '')
  assert.equal(readFileSync(join(env.dataDir, 'gate-runs'), 'utf8'), 'x')
  const workers = env.kernel.conversations.listConversations().filter((c) => c.parentConversationId === ROOT_CONV)
  assert.equal(workers.length, 1)
  assert.equal(workers[0]!.tags.includes('worker'), false)

  const callsBefore = env.faux.state.callCount
  const { run: resumed } = await env.runWorkflow({ resumeFromRunId: started.id, conversationId: ROOT_CONV, wait: true })
  assert.deepEqual(resumed.result, STRUCTURED)
  assert.equal(env.faux.state.callCount, callsBefore)
  assert.equal(readFileSync(join(env.dataDir, 'gate-runs'), 'utf8'), 'x')
  assert.equal((await env.inspectRun(resumed.id)).run.replayedFrom, started.id)
  assert.equal(env.kernel.conversations.listConversations().filter((c) => c.parentConversationId === ROOT_CONV).length, 1)
})

test('工作流2: action() 经 PluginHost 动作总线共享 Schema 校验——合法执行/未知动作/重放不重复 handler', async (t) => {
  const env = await makeWfEnv(t)
  const { run: started } = await env.runWorkflow({
    script: `${META('e2e-action')}return await action("test:probe.echo", { text: "wf-hello" })`,
    conversationId: ROOT_CONV, wait: true,
  })
  assert.deepEqual(started.result, { echoed: 'wf-hello' })
  assert.deepEqual(env.echoCalls, ['wf-hello'])

  const { run: unknown } = await env.runWorkflow({
    script: `${META('e2e-action-unknown')}return await action.withMeta("test:probe.nope", {})`,
    conversationId: ROOT_CONV, wait: true,
  })
  const unknownRes = unknown.result as { ok: boolean; error?: string }
  assert.equal(unknownRes.ok, false)
  assert.match(unknownRes.error ?? '', /未注册的动作|unknown/)
  const unknownNode = (await env.inspectRun(unknown.id)).run.nodes?.find((n) => n.kind === 'action')
  assert.equal(unknownNode?.status, 'failed')
  assert.match(unknownNode?.error ?? '', /未注册的动作|unknown/)

  const { run: resumed } = await env.runWorkflow({ resumeFromRunId: started.id, conversationId: ROOT_CONV, wait: true })
  assert.deepEqual(resumed.result, { echoed: 'wf-hello' })
  assert.deepEqual(env.echoCalls, ['wf-hello'])
})

test('DSL action 派工持久记录直接上游，沿用真实消息来源且不向插件伪造 turnInputs', async (t) => {
  const env = await makeWfEnv(t)
  const { conversations, plugins } = env.kernel
  const observed: unknown[] = []
  await plugins.register({
    id: 'test:inputs', name: '来源探针',
    definePlugin(ctx) {
      ctx.action({
        id: 'probe', description: '记录真实输入', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: { type: 'boolean' }, handler(_, context) { observed.push(context.turnInputs); return true },
      })
      ctx.action({
        id: 'relay', description: '经插件转调', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: { type: 'string' }, async handler() {
          const result = await ctx.host.invokeAction('builtin:workflow', 'subagent', { conversationId: 1, prompt: 'relayed', background: false })
          return (result as { runId: string }).runId
        },
      })
    },
  })
  const inner = `${META('nested-action')}await action('test:inputs.probe', {})
    return (await action('builtin:workflow.subagent', { conversationId: 1, prompt: 'nested', background: false })).runId`
  const script = `${META('parent-action')}return (await action('builtin:workflow.run', { script: ${JSON.stringify(inner)}, wait: true })).run.id`
  env.faux.setResponses([fauxAssistantMessage('standalone child')])
  const { run: standalone } = await env.runWorkflow({ script, wait: true })
  const { run: innerRun } = await env.inspectRun(String(standalone.result))
  const { run: agent } = await env.inspectRun(String(innerRun.result))
  assert.deepEqual(innerRun.source, { upstreamExecutionId: standalone.id })
  assert.deepEqual(agent.source, { upstreamExecutionId: innerRun.id })
  env.faux.setResponses([fauxAssistantMessage('relayed child')])
  const { run: relay } = await env.runWorkflow({ script: `${META('relay')}return action('test:inputs.relay', {})`, wait: true })
  assert.deepEqual((await env.inspectRun(String(relay.result))).run.source, { upstreamExecutionId: relay.id })

  env.faux.setResponses([
    fauxToolMsg('SubagentWorkflow', { script, background: false }), fauxAssistantMessage('turn child'), fauxAssistantMessage('done'),
  ])
  await conversations.submitInput(1, 'dispatch', { requestId: 'real-input' })
  await conversations.waitForIdle(1)
  const { runs } = await plugins.invokeAction('builtin:workflow', 'runs', { conversationId: 1 }) as { runs: WorkflowRunSummary[] }
  const actual = runs.filter(r => r.source?.requestId === 'real-input')
  assert.equal(actual.length, 3)
  const top = actual.find(r => r.name === 'parent-action')!
  const nested = actual.find(r => r.name === 'nested-action')!
  const child = actual.find(r => r.kind === 'subagent')!
  assert.deepEqual(top.source, { conversationId: 1, requestId: 'real-input', inputId: 'real-input' })
  assert.deepEqual(nested.source, { ...top.source, upstreamExecutionId: top.id })
  assert.deepEqual(child.source, { ...top.source, upstreamExecutionId: nested.id })
  assert.deepEqual(observed, [undefined, undefined])
})

test('相同插件和会话 ID 的两个 Hub 嵌套转调时只继承本实例尚未结束的 action 来源', async t => {
  const a = await makeWfEnv(t)
  const b = await makeWfEnv(t)
  assert.notEqual(a.dataDir, b.dataDir)
  const release = deferred()
  let detached!: Promise<string>
  const relay = async (env: typeof a, label: string) => {
    const result = await env.kernel.plugins.invokeAction('test:bridge', 'launch', { label }, { conversationId: 1 })
    return String(result)
  }
  for (const env of [a, b]) {
    await env.kernel.plugins.register({
      id: 'test:bridge',
      definePlugin(ctx) {
        ctx.action<{ label: string }, string>({
          id: 'launch', description: '在当前 Hub 派发',
          inputSchema: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false },
          outputSchema: { type: 'string' },
          async handler({ label }) {
            const { run } = await ctx.host.invokeAction('builtin:workflow', 'run', {
              script: `${META('child')}return 1`, label, conversationId: 1, wait: true,
            }) as { run: WorkflowRunSummary }
            return run.id
          },
        })
        ctx.action({
          id: 'relay', description: '跨 Hub 转调', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          outputSchema: { type: 'array', items: { type: 'string' } },
          async handler() {
            detached = release.promise.then(() => relay(env, 'detached'))
            return [await relay(b, 'other'), await relay(env, 'local')]
          },
        })
      },
    })
  }
  const { run } = await a.runWorkflow({ script: `${META('outer')}return action('test:bridge.relay', {})`, conversationId: 1, wait: true })
  release.resolve()
  const [other, local] = run.result as [string, string]
  assert.deepEqual((await a.inspectRun(local)).run.source, { conversationId: 1, upstreamExecutionId: run.id })
  assert.equal((await a.inspectRun(await detached)).run.source, undefined)
  assert.equal((await b.inspectRun(other)).run.source, undefined)
})

test('DSL 内部异步 run 继承上游消息用于追溯，不重复唤醒原会话', async t => {
  const env = await makeWfEnv(t)
  const { conversations, plugins } = env.kernel
  const child = `${META('inner')}return 42`
  const script = `${META('outer')}return (await action('builtin:workflow.run', { script: ${JSON.stringify(child)} })).run.id`
  env.faux.setResponses([fauxToolMsg('SubagentWorkflow', { script, background: false }), fauxAssistantMessage('done')])
  await conversations.submitInput(1, 'launch', { requestId: 'launch' })
  await conversations.waitForIdle(1)
  const { runs } = await plugins.invokeAction('builtin:workflow', 'runs', { conversationId: 1 }) as { runs: WorkflowRunSummary[] }
  const nested = runs.find(run => run.name === 'inner')!
  assert.equal(nested.source?.requestId, 'launch')
  await waitFor(() => readPersistedHeader(env.kernel, nested.id).phase === 'settled')
  assert.ok(!readPersistedHeader(env.kernel, nested.id).notifyParentOnSettle)
  assert.equal(env.faux.state.callCount, 2)
})

test('DSL action 跨 run、run_graph 和内联 workflow() 共享嵌套上限，拒绝改标签递归', async (t) => {
  const env = await makeWfEnv(t)
  const save = (script: string) => env.kernel.plugins.invokeAction('builtin:workflow', 'save', { script })
  await save(`${META('cycle')}return action.withMeta('builtin:workflow.run_graph', { name: 'cycle', label: 'alias', background: false })`)
  const { run: cycle } = await env.runWorkflow({ name: 'cycle', conversationId: 1, wait: true })
  assert.match((cycle.result as { error: string }).error, /递归/)
  await save(`${META('too-deep')}return 42`)
  await save(`${META('second-level')}return action.withMeta('builtin:workflow.run', { name: 'too-deep', wait: true })`)
  await save(`${META('first-level')}return workflow('second-level')`)
  const { run } = await env.runWorkflow({
    script: `${META('mixed')}return (await action('builtin:workflow.run', { name: 'first-level', wait: true })).run.result`,
    conversationId: 1, wait: true,
  })
  assert.match((run.result as { error: string }).error, /嵌套不能超过 2 层/)
  const { runs } = await env.kernel.plugins.invokeAction('builtin:workflow', 'runs', { all: true }) as { runs: WorkflowRunSummary[] }
  assert.deepEqual(runs.map(r => r.name).sort(), ['cycle', 'first-level', 'mixed'])
})

test('工作流3: turn_settled 钩子收集 completed/failed/aborted 三态与 busy/agent origin 精确记录', async (t) => {
  const { faux, kernel } = await openHelmxApp({ t, prefix: 'helmx-wf-e2e-', builtinFactories: [] })
  const settled: Array<{ outcome: string; origins: string[]; conversationId: number; error?: string }> = []
  await kernel.plugins.register({
    id: 'test:settled-probe', name: '结算探针',
    definePlugin(ctx) {
      ctx.hook.onTurnSettled((p) => {
        settled.push({ outcome: p.outcome, origins: p.inputs.map((i) => i.origin), conversationId: p.conversation.id, ...(p.error !== undefined ? { error: p.error } : {}) })
      })
    },
  } satisfies PluginDefinition)
  const ofConv = (id: number) => settled.filter((s) => s.conversationId === id)

  faux.setResponses([fauxAssistantMessage('好的')])
  await kernel.conversations.submitInput(ROOT_CONV, '第一问')
  await kernel.conversations.waitForIdle(ROOT_CONV)
  assert.deepEqual(ofConv(ROOT_CONV).map((s) => s.outcome), ['completed'])
  assert.deepEqual(settled[0]!.origins, ['human'])

  const failConv = await kernel.conversations.createConversation({ title: '失败会话' })
  faux.setResponses([fauxAssistantMessage('boom', { stopReason: 'error' })])
  await kernel.conversations.submitInput(failConv.id, '会失败的问题')
  await kernel.conversations.waitForIdle(failConv.id)
  assert.equal(ofConv(failConv.id).length, 1)
  assert.equal(ofConv(failConv.id)[0]!.outcome, 'failed')
  assert.ok(ofConv(failConv.id)[0]!.error !== undefined)
  assert.deepEqual(ofConv(failConv.id)[0]!.origins, ['human'])

  const abortConv = await kernel.conversations.createConversation({ title: '中止会话' })
  const abortEntered = deferred<void>()
  faux.setResponses([async (_ctx, opts) => {
    abortEntered.resolve()
    await new Promise<void>((resolve) => {
      if (opts?.signal?.aborted) resolve()
      else opts?.signal?.addEventListener('abort', () => resolve(), { once: true })
    })
    return fauxAssistantMessage('在途取消输出')
  }])
  await kernel.conversations.submitInput(abortConv.id, '会被中止的问题')
  await abortEntered.promise
  await kernel.conversations.abortConversation(abortConv.id)
  await kernel.conversations.waitForIdle(abortConv.id)
  assert.deepEqual(ofConv(abortConv.id).map((s) => s.outcome), ['aborted'])

  const busy = await kernel.conversations.createConversation({ title: '忙碌会话' })
  faux.setResponses([fauxAssistantMessage('第一答'), fauxAssistantMessage('第二答')])
  await kernel.conversations.submitInput(busy.id, '忙碌问题一')
  await kernel.conversations.submitInput(busy.id, '忙碌问题二', { whenBusy: 'followUp' })
  await kernel.conversations.waitForIdle(busy.id)
  assert.ok(ofConv(busy.id).length >= 1 && ofConv(busy.id).every((s) => s.outcome === 'completed'))
  assert.equal(ofConv(busy.id).flatMap((s) => s.origins).filter((o) => o === 'human').length, 2)

  const agentConv = await kernel.conversations.createConversation({ title: 'agent 汇报' })
  faux.setResponses([fauxAssistantMessage('代理收到')])
  await kernel.conversations.submitInput(agentConv.id, '后台代理汇报', { origin: 'agent' })
  await kernel.conversations.waitForIdle(agentConv.id)
  assert.deepEqual(ofConv(agentConv.id).map((s) => ({ o: s.outcome, r: s.origins })), [{ o: 'completed', r: ['agent'] }])
})

test('工作流4: HTTP workflows run/inspect/abort 与 SubagentWorkflow 工具共享同一真实引擎', async (t) => {
  const env = await makeWfEnv(t)
  const hub = await startHub({ kernel: env.kernel as never, port: 0 })
  t.onTestFinished(() => hub.close().catch(() => {}))

  const setup = await fetch(`${hub.url}/api/auth/setup`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: '工作流集成密码八位' }),
  })
  assert.equal(setup.status, 200)
  const { token } = (await setup.json()) as { token: string }
  const postAction = (action: string, input: Record<string, unknown>) =>
    fetch(`${hub.url}/api/actions/builtin:workflow/${action}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ input }),
    })
  const convId = env.kernel.conversations.listConversations()[0]!.id

  const run = await postAction('run', { conversationId: convId, script: `${META('http-pure')}return args.x + 1`, label: '  HTTP自定义标签  ', args: { x: 41 }, wait: true })
  assert.equal(run.status, 200)
  const final = ((await run.json()) as { run: { id: string; name: string; status: string; result?: unknown } }).run
  assert.deepEqual({ status: final.status, name: final.name, result: final.result }, { status: 'completed', name: 'HTTP自定义标签', result: 42 })

  const badLabel = await postAction('run', { conversationId: convId, script: `${META('http-pure')}return 1`, label: '   ' })
  assert.equal(badLabel.status, 400)
  assert.equal(((await badLabel.json()) as { error: { code: string } }).error.code, 'validation_error')
  assert.equal((await postAction('abort', { runId: final.id })).status, 200)
  assert.equal((await postAction('inspect', { runId: 'wf_nosuchrun' })).status, 404)
  const bad = await postAction('run', { args: { x: 1 }, conversationId: convId })
  assert.equal(bad.status, 400)
  assert.equal(((await bad.json()) as { error: { code: string } }).error.code, 'validation_error')
})
