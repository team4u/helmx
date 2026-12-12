/**
 * builtin:workflow env.exec + prepareAction 插件接线集成验收（真实 createHelmx 组合）。
 *
 * 与 app-workflow.integration.test.ts 的分工：本文件专注 3b70fd1e 主线能力经
 * **插件边界**（ctx.host.execEnv / ctx.host.prepareAction）接入后的真实行为：
 * 1. env.exec 经 builtin:workflow run 动作执行真实 shell 命令：当前会话
 *    (nodeId, cwd) 传递（在会话 cwd 内写哨兵文件证明）、result 真实；
 * 2. 失败命令默认抛 env_exec_failed（节点 failed）；allowFailure: true 显式放行；
 * 3. 普通插件动作 preflight invalid input 写幂等失败行（无 action_started），
 *    不留下 non-idempotent uncertain 使 resumeFromRunId 锁死；
 * 4. 插件声明 idempotent: true 的动作在账本幂等标记生效（resume 断链可安全重跑）。
 *
 * 诚实性纪律：不请求模型（纯 action 脚本，faux provider 仅满足启动依赖）；
 * 引擎行为为真实执行（真 worker 线程、真 journal fsync、真 shell）。绝不 mock
 * WorkflowService / execEnv。
 *
 * runner: tsx --test；每项显式 timeout: 60_000。
 */
import { test, type TestContext } from 'vitest'
import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HelmxError, type PluginDefinition } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { readJournal, type WorkflowJournalEntry } from '../src/workflow/dsl/index.js'
import { pluginDataDirName } from '@helmx/kernel'
import { assertRejectsCode } from './helpers/plugin-test-env.js'
import { openHelmxApp } from './helpers/hub-app-harness.js'

const ROOT_CONVERSATION_ID = 1 as const
const META = (name: string) => `export const meta = { name: "${name}", description: "d" }\n`

async function makeEnv(t: TestContext) {
  const { dataDir, kernel } = await openHelmxApp({ t, prefix: 'helmx-wf-env-act-' })
  const convCwd = join(dataDir, 'conv-cwd')
  mkdirSync(convCwd, { recursive: true })
  const conv = await kernel.conversations.createConversation({ title: 'env.exec 靶点会话', cwd: convCwd })

  const echoCalls: string[] = []
  await kernel.plugins.register({
    id: 'test:probe',
    name: '探针',
    definePlugin(ctx) {
      ctx.action<{ text: string }, { echoed: string }>({
        id: 'echo',
        description: '回显',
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
    convCwd,
    convId: conv.id,
    echoCalls,
    runWorkflow: (request: Record<string, unknown>) =>
      kernel.plugins.invokeAction('builtin:workflow', 'run', request) as Promise<{ run: WorkflowRunSummary }>,
    inspectRun: (runId: string) =>
      kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId }) as Promise<{ run: WorkflowRunSummary }>,
  }
}

test('env.exec1: 插件边界真实 shell——会话 (nodeId,cwd) 传递、失败默认拒绝、allowFailure 放行', async (t) => {
  const env = await makeEnv(t)
  const sentinel = join(env.convCwd, 'cwd-proof.txt')

  const writeCmd = JSON.stringify(['node', '-e', `require('node:fs').writeFileSync(${JSON.stringify(sentinel)},
    process.cwd())`])
  const { run: ok } = await env.runWorkflow({
    script:
      META('env-act-ok') +
      `const res = await action("env.exec", { command: JSON.parse(${JSON.stringify(writeCmd)}) },
        { idempotent: true, label: "write-cwd" })\n` +
      'return res',
    conversationId: env.convId,
    wait: true,
  })
  const result = ok.result as { ok: boolean; exitCode: number }
  assert.equal(ok.status, 'completed', ok.error)
  assert.equal(result.ok, true)
  assert.equal(result.exitCode, 0)
  assert.ok(existsSync(sentinel), '哨兵文件必须写入（命令真实执行）')
  assert.equal(readFileSync(sentinel, 'utf-8'), env.convCwd, '命令必须在会话绑定 cwd 内执行')

  // 2) 失败命令默认 env_exec_failed
  const failCmd = JSON.stringify(['node', '-e', "process.stderr.write('boom'); process.exit(3)"])
  const failErr = await assertRejectsCode(
    () =>
      env.runWorkflow({
        script:
          META('env-act-fail') +
          `const res = await action("env.exec", { command: JSON.parse(${JSON.stringify(failCmd)}) })\nreturn res`,
        conversationId: env.convId,
        wait: true,
      }),
    'workflow_failed',
    undefined,
    /命令执行失败.*exitCode=3/,
  )
  assert.match(failErr.message, /boom/)

  // 3) allowFailure: true 显式放行
  const exitCmd = JSON.stringify(['node', '-e', 'process.exit(7)'])
  const { run: tolerated } = await env.runWorkflow({
    script:
      META('env-act-tolerate') +
      `const res = await action("env.exec", { command: JSON.parse(${JSON.stringify(exitCmd)}),
        allowFailure: true })\nreturn res`,
    conversationId: env.convId,
    wait: true,
  })
  const toleratedResult = tolerated.result as { ok: boolean; exitCode: number | null }
  assert.equal(tolerated.status, 'completed', tolerated.error)
  assert.equal(toleratedResult.ok, false)
  assert.equal(toleratedResult.exitCode, 7)
})

test('env.exec2: 普通插件动作 preflight invalid input 不锁死 resume；声明 idempotent 生效', async (t) => {
  const env = await makeEnv(t)
  const err = await assertRejectsCode(
    () =>
      env.runWorkflow({
        script:
          META('preflight-invalid') +
          'const a = await action("test:probe.echo", { text: "" })\nif (!a) throw new Error("step failed")\nreturn a',
        conversationId: env.convId,
        wait: true,
      }),
    'workflow_failed',
  )
  const failedRunId = (err.details as { runId?: string } | undefined)?.runId
  assert.ok(typeof failedRunId === 'string')

  const badRun = (await env.inspectRun(failedRunId)).run
  assert.equal(badRun.status, 'failed', `参数错误应显式失败：${badRun.error}`)
  const badNode = badRun.nodes?.find((n) => n.kind === 'action')
  assert.ok(badNode && badNode.status === 'failed')
  assert.match(badNode.error ?? '', /reference validation failed|minLength|must NOT have fewer/)
  assert.deepEqual(env.echoCalls, [], '非法输入不执行 handler')

  const journalPath = join(env.dataDir, 'plugins', pluginDataDirName('builtin:workflow'), 'runs',
    `${failedRunId}.jsonl`)
  assert.ok(existsSync(journalPath), `journal 应存在：${journalPath}`)
  const journal = readJournal(journalPath)
  assert.equal(journal.actionUncertain, false)
  assert.equal(journal.entries.some((e) => e.type === 'action_started'), false)
  const failedLine = journal.entries.find((e): e is Extract<WorkflowJournalEntry,
    { type: 'action' }> => e.type === 'action')
  assert.ok(failedLine && failedLine.idempotent === true)

  const { run: resumed } = await env.runWorkflow({
    script: META('preflight-invalid') + 'const a = await action("test:probe.echo", { text: "after-fix" })\nreturn a',
    resumeFromRunId: failedRunId,
    conversationId: env.convId,
    wait: true,
  })
  assert.equal(resumed.status, 'completed', `resume 不得被 uncertain 锁死：${resumed.error}`)
  assert.deepEqual(resumed.result, { echoed: 'after-fix' })
  assert.deepEqual(env.echoCalls, ['after-fix'])
})

test('env.exec3: 插件声明 idempotent: true 的动作在账本生效（resume 失败步安全重跑）', async (t) => {
  const { dataDir, kernel } = await openHelmxApp({ t, prefix: 'helmx-wf-idem-' })
  let handlerRuns = 0
  let shouldFail = true
  await kernel.plugins.register({
    id: 'test:idem',
    name: '幂等探针',
    definePlugin(ctx) {
      ctx.action<Record<string, never>, { n: number }>({
        id: 'probe',
        description: '幂等探针动作',
        idempotent: true,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: {
          type: 'object',
          properties: { n: { type: 'number' } },
          required: ['n'],
          additionalProperties: false,
        },
        handler: () => {
          handlerRuns++
          if (shouldFail) throw new HelmxError('probe_failed', '第一次执行失败', 500)
          return { n: handlerRuns }
        },
      })
    },
  } satisfies PluginDefinition)

  const runWorkflow = (request: Record<string, unknown>) =>
    kernel.plugins.invokeAction('builtin:workflow', 'run', request) as Promise<{ run: WorkflowRunSummary }>
  const idemScript = META(
    'idem-probe') + 'const a = await action("test:idem.probe", {})\nif (!a) throw new Error("probe failed")\nreturn a'

  const err = await assertRejectsCode(
    () => runWorkflow({ script: idemScript, conversationId: ROOT_CONVERSATION_ID, wait: true }),
    'workflow_failed',
  )
  const failedRunId = (err.details as { runId?: string } | undefined)?.runId
  assert.ok(typeof failedRunId === 'string')
  const firstRun = (await kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId: failedRunId })) as {
    run: WorkflowRunSummary
  }
  assert.equal(firstRun.run.status, 'failed')
  assert.equal(handlerRuns, 1)

  const journal = readJournal(join(dataDir, 'plugins', pluginDataDirName('builtin:workflow'), 'runs',
    `${failedRunId}.jsonl`))
  const failedAction = journal.entries.find((e): e is Extract<WorkflowJournalEntry,
    { type: 'action' }> => e.type === 'action' && !e.ok)
  assert.ok(failedAction && failedAction.idempotent === true)
  assert.equal(journal.failedActions, 0)

  shouldFail = false
  const { run: resumed } = await runWorkflow({
    script: idemScript,
    resumeFromRunId: failedRunId,
    conversationId: ROOT_CONVERSATION_ID,
    wait: true,
  })
  assert.equal(resumed.status, 'completed', `幂等失败 resume 必须可重跑：${resumed.error}`)
  assert.deepEqual(resumed.result, { n: 2 })
  assert.equal(handlerRuns, 2)
})
