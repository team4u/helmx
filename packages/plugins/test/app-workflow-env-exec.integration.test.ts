import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { HelmxError, type PluginDefinition } from '@helmx/protocol'
import { pluginDataDirName } from '@helmx/kernel'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { readJournal, type WorkflowJournalEntry } from '../src/workflow/dsl/index.js'
import { openHelmxApp } from './helpers/hub-app-harness.js'
import { assertRejectsCode } from './helpers/plugin-test-env.js'

const META = (name: string) => `export const meta = { name: "${name}", description: "d" }\n`
type ActionLine = Extract<WorkflowJournalEntry, { type: 'action' }>

async function makeEnv(t: TestContext) {
  const { dataDir, kernel } = await openHelmxApp({ t, prefix: 'helmx-wf-env-act-', builtinFactories: [createWorkflowPlugin] })
  const convCwd = join(dataDir, 'conv-cwd')
  mkdirSync(convCwd, { recursive: true })
  const conv = await kernel.conversations.createConversation({ title: 'env.exec 靶点会话', cwd: convCwd })
  const echoCalls: string[] = []
  const idem = { runs: 0, shouldFail: true }
  await kernel.plugins.register({
    id: 'test:probe',
    name: '探针',
    definePlugin(ctx) {
      ctx.action<{ text: string }, { echoed: string }>({
        id: 'echo', description: '回显',
        inputSchema: { type: 'object', properties: { text: { type: 'string', minLength: 1 } }, required: ['text'], additionalProperties: false },
        outputSchema: { type: 'object', properties: { echoed: { type: 'string' } }, required: ['echoed'], additionalProperties: false },
        handler: (input) => { echoCalls.push(input.text); return { echoed: input.text } },
      })
      ctx.action<Record<string, never>, { n: number }>({
        id: 'idem', description: '幂等探针动作', idempotent: true,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false },
        handler: () => {
          idem.runs++
          if (idem.shouldFail) throw new HelmxError('probe_failed', '第一次执行失败', 500)
          return { n: idem.runs }
        },
      })
    },
  } satisfies PluginDefinition)
  return {
    dataDir, convCwd, convId: conv.id, echoCalls, idem,
    journalPath: (runId: string) => join(dataDir, 'plugins', pluginDataDirName('builtin:workflow'), 'runs', `${runId}.jsonl`),
    runWorkflow: (request: Record<string, unknown>) =>
      kernel.plugins.invokeAction('builtin:workflow', 'run', request) as Promise<{ run: WorkflowRunSummary }>,
    inspectRun: (runId: string) =>
      kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId }) as Promise<{ run: WorkflowRunSummary }>,
  }
}

test('env.exec1: 插件边界真实 shell——会话 (nodeId,cwd) 传递、失败默认拒绝、allowFailure 放行', async (t) => {
  const env = await makeEnv(t)
  const sentinel = join(env.convCwd, 'cwd-proof.txt')
  const writeCmd = ['node', '-e', `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, process.cwd())`]
  const { run: ok } = await env.runWorkflow({
    script: `${META('env-act-ok')}return await action("env.exec", { command: ${JSON.stringify(writeCmd)} }, { idempotent: true, label: "write-cwd" })`,
    conversationId: env.convId, wait: true,
  })
  assert.equal(ok.status, 'completed', ok.error)
  assert.deepEqual({ ok: (ok.result as { ok: boolean }).ok, exitCode: (ok.result as { exitCode: number }).exitCode }, { ok: true, exitCode: 0 })
  assert.ok(existsSync(sentinel), '哨兵文件必须写入（命令真实执行）')
  assert.equal(readFileSync(sentinel, 'utf-8'), env.convCwd, '命令必须在会话绑定 cwd 内执行')

  const failCmd = ['node', '-e', "process.stderr.write('boom'); process.exit(3)"]
  const failErr = await assertRejectsCode(
    () => env.runWorkflow({ script: `${META('env-act-fail')}return await action("env.exec", { command: ${JSON.stringify(failCmd)} })`, conversationId: env.convId, wait: true }),
    'workflow_failed', undefined, /命令执行失败.*exitCode=3/,
  )
  assert.match(failErr.message, /boom/)

  const { run: tolerated } = await env.runWorkflow({
    script: `${META('env-act-tolerate')}return await action("env.exec", { command: ["node", "-e", "process.exit(7)"], allowFailure: true })`,
    conversationId: env.convId, wait: true,
  })
  assert.equal(tolerated.status, 'completed', tolerated.error)
  assert.deepEqual({ ok: (tolerated.result as { ok: boolean }).ok, exitCode: (tolerated.result as { exitCode: number | null }).exitCode }, { ok: false, exitCode: 7 })
})

test('env.exec 运行的历史输出跟随节点读取权限，恢复读取无需重跑', async t => {
  const env = await makeEnv(t)
  const { run } = await env.runWorkflow({
    script: `${META('node-output')}return (await action('env.exec', { command: ['node', '-p', '123456789'] })).output`,
    conversationId: env.convId, wait: true,
  })
  const dir = join(env.dataDir, 'resource-access')
  mkdirSync(dir, { recursive: true })
  const grant = (role: 'None' | 'Viewer') => writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [{
    id: 'user:owner', groups: [], grants: [
      { scope: { provider: 'core:hub', kind: 'hub', id: 'local' }, role: 'Admin' },
      { scope: { provider: 'core:nodes', kind: 'node', id: 'local' }, role },
    ],
  }] }))
  assert.match(String(run.result), /123456789/)
  grant('None')
  const denied = (await env.inspectRun(run.id)).run
  assert.equal(denied.errorCode, 'workflow_delivery_failed')
  assert.equal(denied.result, undefined)
  grant('Viewer')
  assert.equal((await env.inspectRun(run.id)).run.result, run.result)
})

test('env.exec2: 普通插件动作 preflight invalid input 不锁死 resume；声明 idempotent 生效', async (t) => {
  const env = await makeEnv(t)
  const err = await assertRejectsCode(
    () => env.runWorkflow({ script: `${META('preflight-invalid')}const a = await action("test:probe.echo", { text: "" })\nif (!a) throw new Error("step failed")\nreturn a`, conversationId: env.convId, wait: true }),
    'workflow_failed', undefined, /reference validation failed|minLength|must NOT have fewer/,
  )
  const failedRunId = (err.details as { runId?: string } | undefined)?.runId
  assert.ok(typeof failedRunId === 'string' && failedRunId.length > 0)
  const badRun = (await env.inspectRun(failedRunId)).run
  assert.equal(badRun.status, 'failed', `参数错误应显式失败：${badRun.error}`)
  const badNode = badRun.nodes?.find((n) => n.kind === 'action')
  assert.ok(badNode && badNode.status === 'failed')
  assert.match(badNode.error ?? '', /reference validation failed|minLength|must NOT have fewer/)
  assert.deepEqual(env.echoCalls, [], '非法输入不执行 handler')

  const jPath = env.journalPath(failedRunId)
  assert.ok(existsSync(jPath), `journal 应存在：${jPath}`)
  const journal = readJournal(jPath)
  assert.equal(journal.actionUncertain, false)
  assert.equal(journal.entries.some((e) => e.type === 'action_started'), false)
  assert.ok(journal.entries.find((e): e is ActionLine => e.type === 'action')?.idempotent === true)

  const { run: resumed } = await env.runWorkflow({
    script: `${META('preflight-invalid')}return await action("test:probe.echo", { text: "after-fix" })`,
    resumeFromRunId: failedRunId, conversationId: env.convId, wait: true,
  })
  assert.equal(resumed.status, 'completed', `resume 不得被 uncertain 锁死：${resumed.error}`)
  assert.deepEqual(resumed.result, { echoed: 'after-fix' })
  assert.deepEqual(env.echoCalls, ['after-fix'])
})

test('env.exec3: 插件声明 idempotent: true 的动作在账本生效（resume 失败步安全重跑）', async (t) => {
  const env = await makeEnv(t)
  const idemScript = `${META('idem-probe')}const a = await action("test:probe.idem", {})\nif (!a) throw new Error("probe failed")\nreturn a`
  const err = await assertRejectsCode(
    () => env.runWorkflow({ script: idemScript, conversationId: 1, wait: true }),
    'workflow_failed',
  )
  const failedRunId = (err.details as { runId?: string } | undefined)?.runId
  assert.ok(typeof failedRunId === 'string')
  assert.equal((await env.inspectRun(failedRunId)).run.status, 'failed')
  assert.equal(env.idem.runs, 1)

  const journal = readJournal(env.journalPath(failedRunId))
  assert.ok(journal.entries.find((e): e is ActionLine => e.type === 'action' && !e.ok)?.idempotent === true)
  assert.equal(journal.failedActions, 0)

  env.idem.shouldFail = false
  const { run: resumed } = await env.runWorkflow({ script: idemScript, resumeFromRunId: failedRunId, conversationId: 1, wait: true })
  assert.equal(resumed.status, 'completed', `幂等失败 resume 必须可重跑：${resumed.error}`)
  assert.deepEqual(resumed.result, { n: 2 })
  assert.equal(env.idem.runs, 2)
})
