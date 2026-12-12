/**
 * helmx 工作流端到端集成验收（app-workflow 组合链路，不修改实现）。
 *
 * 与 core.integration.test.ts 的分工：本文件专注 WorkflowService 经
 * builtin:workflow 插件（createHelmx 组合）后的两条真链路：
 * 1. workflow.run(script agent(...,{schema,gate})) -> agent_spawn 管道 -> 原生
 *    subagent（真子会话 + faux register_structured_output 工具自愈）-> gate
 *    真实 shell 只执行一次（sentinel 文件计数）-> wait 返回 Schema 校验对象；
 *    resumeFromRunId 相同 script 默认 args 命中账本前缀：不再 faux 调用、
 *    不重跑 gate（副作用不重复）。
 * 2. ctx.action 经 WorkflowService.action()（'test:probe.echo' 全限定 ID）->
 *    与 HTTP / CLI / executeTool 共享同一 Schema 校验器；action 完成后 resume
 *    不重复执行 handler。
 *
 * 诚实性纪律：模型输出全部来自 faux 脚本；引擎行为为真实执行（真 worker 线程、
 * 真 journal fsync、真 shell gate）。绝不 mock WorkflowService / spawnAgent。
 *
 * runner: tsx --test；每项显式 timeout: 60_000。
 */
import { test, type TestContext } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { PluginDefinition } from '@helmx/protocol'
import { startHub } from '@helmx/hub-http'
import { assertRejectsCode, deferred, fauxToolMsg } from './helpers/plugin-test-env.js'
import { openHelmxApp } from './helpers/hub-app-harness.js'
import assert from 'node:assert/strict'

/** 初始会话 id（SDK 保留 #1 承载；普通会话语义，无产品级特权）。 */
const ROOT_CONVERSATION_ID = 1 as const

async function makeWfEnv(t: TestContext) {
  const { dataDir, faux, app, kernel } = await openHelmxApp({ t, prefix: 'helmx-wf-e2e-' })
  const echoCalls: string[] = []
  await kernel.plugins.register({
    id: 'test:probe',
    name: '工作流探针',
    definePlugin(ctx) {
      ctx.action<{ text: string }, { echoed: string }>({
        id: 'echo',
        description: '回显',
        cli: { command: ['probe', 'echo'] },
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string', minLength: 1 } },
          required: ['text'],
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: { echoed: { type: 'string' } },
          required: ['echoed'],
          additionalProperties: false,
        },
        handler: (input) => {
          echoCalls.push(input.text)
          return { echoed: input.text }
        },
      })
    },
  } satisfies PluginDefinition)
  return {
    dataDir,
    faux,
    app,
    kernel,
    echoCalls,
    runWorkflow: (request: Record<string, unknown>) =>
      kernel.plugins.invokeAction('builtin:workflow', 'run', request) as Promise<{
        run: import('../src/contracts.js').WorkflowRunSummary
      }>,
    inspectRun: (runId: string) =>
      kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId }) as Promise<{
        run: import('../src/contracts.js').WorkflowRunSummary
      }>,
  }
}

test('工作流1: agent schema/gate 真链路——原生 spawn + StructuredOutput 自愈 + gate shell 只跑一次 + resume 前缀命中不重跑', async (t) => {
  const env = await makeWfEnv(t)
  const gateCmd = `printf x >> gate-runs && [ "$(cat gate-runs | wc -c)" -ge 1 ]`
  const script =
    'export const meta = { name: "e2e-agent", description: "schema+gate" }\n' +
    'const v = await agent("提取数字", { schema: { type: "object", properties: { answer: { type: "number" } }, required: ["answer"], additionalProperties: false }, gate: ' +
    JSON.stringify(gateCmd) +
    ' })\n' +
    'return v'

  const STRUCTURED = { answer: 42 }
  env.faux.setResponses([
    fauxToolMsg('register_structured_output', { output: STRUCTURED }),
    fauxAssistantMessage('已提交结构化结果'),
  ])

  const { run: started } = await env.runWorkflow({ script, conversationId: ROOT_CONVERSATION_ID, wait: true })
  assert.ok(started.id.startsWith('wf_'), 'runId 应为 wf_ 前缀')
  assert.deepEqual(started.result, STRUCTURED, `wait 应返回 Schema 校验通过的结构化对象，节点诊断：${JSON.stringify(started.nodes)}`)
  assert.equal(started.status, 'completed', `run 应完成：${started.error ?? ''}`)
  assert.equal(readFileSync(join(env.dataDir, 'gate-runs'), 'utf8'), 'x', 'gate 恰好执行一次')

  const workers = env.kernel.conversations.listConversations().filter((c) =>
    c.parentConversationId === ROOT_CONVERSATION_ID)
  assert.equal(workers.length, 1, '应派生恰好 1 个原生子会话')
  assert.equal(workers[0]!.tags.includes('worker'), false)

  // resume：命中账本前缀 —— 不再调用模型、不重跑 gate、不新增子会话
  const modelCallsBefore = env.faux.state.callCount
  const gateRunsBefore = readFileSync(join(env.dataDir, 'gate-runs'), 'utf8')
  const { run: resumed } = await env.runWorkflow({ resumeFromRunId: started.id, conversationId: ROOT_CONVERSATION_ID,
    wait: true })
  assert.deepEqual(resumed.result, STRUCTURED, '重放结果与原 run 一致（账本前缀命中）')
  assert.equal(env.faux.state.callCount, modelCallsBefore, 'resume 不得再发起模型调用')
  assert.equal(readFileSync(join(env.dataDir, 'gate-runs'), 'utf8'), gateRunsBefore, 'resume 不得重跑 gate')
  assert.equal((await env.inspectRun(resumed.id)).run.replayedFrom, started.id, '公开摘要应保留重放来源')
  assert.equal(env.kernel.conversations.listConversations().filter((c) =>
    c.parentConversationId === ROOT_CONVERSATION_ID).length, 1)
})

test('工作流2: action() 经 PluginHost 动作总线共享 Schema 校验——合法执行/非法显式失败/重放不重复 handler', async (t) => {
  const env = await makeWfEnv(t)
  const script =
    'export const meta = { name: "e2e-action", description: "action bus" }\n' +
    'const a = await action("test:probe.echo", { text: "wf-hello" })\n' +
    'return a'

  const { run: started } = await env.runWorkflow({ script, conversationId: ROOT_CONVERSATION_ID, wait: true })
  assert.deepEqual(started.result, { echoed: 'wf-hello' }, 'action 结果应回传脚本')
  assert.deepEqual(env.echoCalls, ['wf-hello'], 'handler 恰好执行一次')

  // 非法入参：共享校验器直抛错误导致 run 显式 failed
  const badScript =
    'export const meta = { name: "e2e-action-bad", description: "bad input" }\n' +
    'const a = await action("test:probe.echo", { text: "" })\n' +
    'return a'
  const badErr = await assertRejectsCode(
    () => env.runWorkflow({ script: badScript, conversationId: ROOT_CONVERSATION_ID, wait: true }),
    'workflow_failed',
    undefined,
    /reference validation failed|minLength|must NOT have fewer/,
  )
  const badRunId = (badErr.details as { runId?: string } | undefined)?.runId ?? ''
  assert.ok(badRunId !== '', '失败详情应携带 runId')
  const badNode = (await env.inspectRun(badRunId)).run.nodes?.find((n) => n.kind === 'action')
  assert.ok(badNode)
  assert.equal(badNode.status, 'failed', '非法入参动作节点应显式 failed')
  assert.match(badNode.error ?? '', /reference validation failed|minLength|must NOT have fewer/)
  assert.deepEqual(env.echoCalls, ['wf-hello'], '非法输入不执行 handler（计数不增）')

  // 未知动作全限定 ID 经 action.withMeta 捕获结构化错误 + 节点 failed
  const unknownScript =
    'export const meta = { name: "e2e-action-unknown", description: "unknown" }\n' +
    'return await action.withMeta("test:probe.nope", {})'
  const { run: unknown } = await env.runWorkflow({ script: unknownScript, conversationId: ROOT_CONVERSATION_ID,
    wait: true })
  const unknownRes = unknown.result as { ok: boolean; error?: string }
  assert.equal(unknownRes.ok, false)
  assert.match(unknownRes.error ?? '', /未注册的动作|unknown/)
  const unknownNode = (await env.inspectRun(unknown.id)).run.nodes?.find((n) => n.kind === 'action')
  assert.ok(unknownNode && unknownNode.status === 'failed')
  assert.match(unknownNode.error ?? '', /未注册的动作|unknown/)

  // resume：action 终态行重放直接复用，绝不重执行 handler
  const { run: resumed } = await env.runWorkflow({ resumeFromRunId: started.id, conversationId: ROOT_CONVERSATION_ID,
    wait: true })
  assert.deepEqual(resumed.result, { echoed: 'wf-hello' })
  assert.deepEqual(env.echoCalls, ['wf-hello'], 'resume 重放不得重复执行 action handler')
})

test('工作流3: turn_settled 钩子收集 completed/failed/aborted 三态各一次，inputs origin 精确记录', async (t) => {
  const { faux, kernel } = await openHelmxApp({ t, prefix: 'helmx-wf-e2e-' })
  const settled: Array<{ outcome: string; origins: string[]; conversationId: number; error?: string }> = []
  await kernel.plugins.register({
    id: 'test:settled-probe',
    name: '结算探针',
    definePlugin(ctx) {
      ctx.hook.onTurnSettled((payload) => {
        settled.push({
          outcome: payload.outcome,
          origins: payload.inputs.map((i) => i.origin),
          conversationId: payload.conversation.id,
          ...(payload.error !== undefined ? { error: payload.error } : {}),
        })
      })
    },
  } satisfies PluginDefinition)

  // completed
  faux.setResponses([fauxAssistantMessage('好的')])
  await kernel.conversations.submitInput(ROOT_CONVERSATION_ID, '第一问')
  await kernel.conversations.waitForIdle(ROOT_CONVERSATION_ID)
  assert.deepEqual(settled.filter((s) => s.conversationId === ROOT_CONVERSATION_ID).map((s) => s.outcome),
    ['completed'])
  assert.deepEqual(settled[0]!.origins, ['human'])

  // failed
  const child = await kernel.conversations.createConversation({ title: '失败会话' })
  faux.setResponses([fauxAssistantMessage('boom', { stopReason: 'error' })])
  await kernel.conversations.submitInput(child.id, '会失败的问题')
  await kernel.conversations.waitForIdle(child.id)
  const childSettled = settled.filter((s) => s.conversationId === child.id)
  assert.equal(childSettled.length, 1)
  assert.equal(childSettled[0]!.outcome, 'failed')
  assert.ok(childSettled[0]!.error !== undefined)
  assert.deepEqual(childSettled[0]!.origins, ['human'])

  // aborted
  const child2 = await kernel.conversations.createConversation({ title: '中止会话' })
  const abortEntered = deferred<void>()
  faux.setResponses([
    async (_ctx, opts) => {
      abortEntered.resolve()
      await new Promise<void>((resolve) => {
        if (opts?.signal?.aborted) resolve()
        else opts?.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      return fauxAssistantMessage('这是一段在途被取消的输出内容')
    },
  ])
  await kernel.conversations.submitInput(child2.id, '会被中止的问题')
  await abortEntered.promise
  await kernel.conversations.abortConversation(child2.id)
  await kernel.conversations.waitForIdle(child2.id)
  const child2Settled = settled.filter((s) => s.conversationId === child2.id)
  assert.equal(child2Settled.length, 1)
  assert.equal(child2Settled[0]!.outcome, 'aborted')

  // busy followUp
  const busy = await kernel.conversations.createConversation({ title: '忙碌会话' })
  faux.setResponses([fauxAssistantMessage('第一答'), fauxAssistantMessage('第二答')])
  await kernel.conversations.submitInput(busy.id, '忙碌问题一')
  await kernel.conversations.submitInput(busy.id, '忙碌问题二', { whenBusy: 'followUp' })
  await kernel.conversations.waitForIdle(busy.id)
  const busySettled = settled.filter((s) => s.conversationId === busy.id)
  assert.ok(busySettled.length >= 1 && busySettled.every((s) => s.outcome === 'completed'))
  assert.equal(busySettled.flatMap((s) => s.origins).filter((o) => o === 'human').length, 2)

  // agent origin
  const agentConv = await kernel.conversations.createConversation({ title: 'agent 汇报' })
  faux.setResponses([fauxAssistantMessage('代理收到')])
  await kernel.conversations.submitInput(agentConv.id, '后台代理汇报', { origin: 'agent' })
  await kernel.conversations.waitForIdle(agentConv.id)
  const agentSettled = settled.filter((s) => s.conversationId === agentConv.id)
  assert.equal(agentSettled.length, 1)
  assert.equal(agentSettled[0]!.outcome, 'completed')
  assert.deepEqual(agentSettled[0]!.origins, ['agent'])
})

test('工作流4: HTTP workflows run/inspect/abort 与 SubagentWorkflow 工具共享同一真实引擎', async (t) => {
  const env = await makeWfEnv(t)
  const hub = await startHub({ kernel: env.kernel as never, port: 0 })
  t.onTestFinished(() => hub.close().catch(() => {}))

  const setup = await fetch(`${hub.url}/api/auth/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: '工作流集成密码八位' }),
  })
  assert.equal(setup.status, 200)
  const token = (JSON.parse(await setup.text()) as { token: string }).token
  const postAction = (action: string, input: Record<string, unknown>) =>
    fetch(`${hub.url}/api/actions/builtin:workflow/${action}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ input }),
    })
  const convId = env.kernel.conversations.listConversations()[0]!.id

  const run = await postAction('run', {
    conversationId: convId,
    script: 'export const meta = { name: "http-pure", description: "t" }\nreturn args.x + 1',
    label: '  HTTP自定义标签  ',
    args: { x: 41 },
    wait: true,
  })
  assert.equal(run.status, 200)
  const final = (
    JSON.parse(await run.text()) as { run: { id: string; name: string; status: string; result?: unknown } }).run
  assert.equal(final.status, 'completed')
  assert.equal(final.name, 'HTTP自定义标签')
  assert.equal(final.result, 42)

  // 空白 label：显式 400 validation_error
  const badLabel = await postAction('run', {
    conversationId: convId,
    script: 'export const meta = { name: "http-pure", description: "t" }\nreturn 1',
    label: '   ',
  })
  assert.equal(badLabel.status, 400)
  assert.equal((JSON.parse(await badLabel.text()) as { error: { code: string } }).error.code, 'validation_error')

  // abort Done run：幂等成功；未知 runId inspect：显式 404；无 script/name：显式 400
  assert.equal((await postAction('abort', { runId: final.id })).status, 200)
  assert.equal((await postAction('inspect', { runId: 'wf_nosuchrun' })).status, 404)
  const bad = await postAction('run', { args: { x: 1 }, conversationId: convId })
  assert.equal(bad.status, 400)
  assert.equal((JSON.parse(await bad.text()) as { error: { code: string } }).error.code, 'validation_error')
})
